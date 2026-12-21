import { concat } from "../edge-utils.js";
import { isAbsentError } from "../git-errors.js";
import { parseCommitLinks } from "../object-parse.js";
import { listPullHeadRefNames } from "../ops/branch.js";
import type { Repo } from "../ops/types.js";
import { parsePackDirectory } from "../pack-files.js";
import { getPackReader } from "../pack-reader.js";
import { looseReader, MissingObjectError, streamPack } from "../pack-writer.js";
import { listAllRefs } from "./info-refs.js";
import { parsePktLines, pktLine, sideBandStream } from "./pkt-line.js";
import {
	collectCommitAncestry,
	collectReachableOids,
	readGraphObjects,
} from "./reachability.js";
import {
	type HttpHooks,
	rawFs,
	runStep,
	type StreamedGitHttpResult,
} from "./types.js";

const ZERO_OID = "0".repeat(40);

export interface UploadPackOptions {
	/**
	 * Called once before the reachability walk — wire loose-object detection
	 * (`GitFs.detectLooseObjects`) here so a fully packed repo's walk doesn't
	 * pay a doomed loose-object probe per object.
	 */
	beforeWalk?: () => Promise<void>;
}

const OID_RE = /^[0-9a-f]{40}$/;
const LOOSE_FANOUT_RE = /^[0-9a-f]{2}$/;

function result(body: StreamedGitHttpResult["body"]): StreamedGitHttpResult {
	return {
		status: 200,
		headers: {
			"Content-Type": "application/x-git-upload-pack-result",
			"Cache-Control": "no-cache",
		},
		body,
	};
}

/** A protocol-level error the client prints ("ERR …"), not an HTTP failure. */
function errorResult(message: string): StreamedGitHttpResult {
	return result(pktLine(`ERR ${message}\n`));
}

/** Parsed upload-pack request: oids are always 40 lowercase hex digits. */
export function parseUploadPackRequest(body: Uint8Array): {
	wants: string[];
	haves: string[];
	done: boolean;
	capabilities: string[];
	invalid: boolean;
} {
	const wants: string[] = [];
	const haves: string[] = [];
	let done = false;
	let invalid = false;
	let capabilities: string[] | undefined;
	for (const line of parsePktLines(body)) {
		if (!line) continue;
		const text = line.replace(/\n$/, "");
		if (text.startsWith("want ")) {
			const [oid, ...caps] = text.slice(5).split(" ");
			if (capabilities === undefined) capabilities = caps.filter(Boolean);
			if (oid !== undefined && OID_RE.test(oid)) wants.push(oid);
			else invalid = true;
		} else if (text.startsWith("have ")) {
			const oid = text.slice(5).trim();
			if (OID_RE.test(oid)) {
				if (oid !== ZERO_OID) haves.push(oid);
			} else {
				invalid = true;
			}
		} else if (text === "done") {
			done = true;
		}
	}
	return {
		wants: [...new Set(wants)],
		haves: [...new Set(haves)],
		done,
		capabilities: capabilities ?? [],
		invalid,
	};
}

/**
 * The pack a fresh clone can be served verbatim, or null. Only safe when
 * nothing lives outside it (no loose objects, exactly one pack) and it holds
 * every wanted object — a repo with commits written as loose objects after
 * its last repack would otherwise clone incomplete.
 *
 * It must also hold nothing a clone may not have. A pack's contents are not
 * limited to what the refs reach: a repack keeps every pull request head, and
 * a `.keep` pack keeps objects no ref names yet. Either makes the pack hold
 * objects outside the advertised history, so it is never served verbatim.
 */
async function servableSinglePack(
	repo: Repo,
	wants: readonly string[],
	hooks?: HttpHooks,
): Promise<string | null> {
	const fsp = rawFs(repo);
	const objectsDir = `${repo.gitdir}/objects`;
	const readdir = async (path: string): Promise<string[]> => {
		try {
			return await fsp.readdir(path);
		} catch (error) {
			if (isAbsentError(error)) return [];
			throw error;
		}
	};
	const [objectEntries, packEntries] = await runStep(
		hooks,
		"readdir objects + objects/pack",
		() => Promise.all([readdir(objectsDir), readdir(`${objectsDir}/pack`)]),
	);
	const reader = getPackReader(repo);
	// The graph walk needs these indexes too if the fast path is unavailable.
	const [pack] = await reader.packs(packEntries);
	if (objectEntries.some((name) => LOOSE_FANOUT_RE.test(name))) return null;
	const listed = parsePackDirectory(packEntries);
	if (listed.some((file) => file.kind === "keep")) return null;
	if (listed.filter((file) => file.kind === "pack").length !== 1) return null;
	if ((await listPullHeadRefNames(repo)).length > 0) return null;
	if (!pack) return null;
	const complete = (
		await Promise.all(
			wants.map(async (oid) => (await reader.locate(oid)) !== null),
		)
	).every(Boolean);
	return complete ? pack.key : null;
}

/** The pack body: a stored pack streamed as it is, side-band framed when asked for. */
async function streamStoredPack(
	repo: Repo,
	packKey: string,
	framed: boolean,
	acknowledgement: Uint8Array<ArrayBuffer>,
): Promise<StreamedGitHttpResult | null> {
	const { getStream } = rawFs(repo);
	if (!getStream) return null;
	const body = await getStream.call(rawFs(repo), packKey);
	if (!body) return null;
	return result(
		sideBandOrRaw(
			acknowledgement,
			body as ReadableStream<Uint8Array<ArrayBuffer>>,
			framed,
		),
	);
}

function sideBandOrRaw(
	acknowledgement: Uint8Array<ArrayBuffer>,
	pack: ReadableStream<Uint8Array<ArrayBuffer>>,
	framed: boolean,
): ReadableStream<Uint8Array<ArrayBuffer>> {
	return framed
		? sideBandStream(pack, acknowledgement)
		: prefixed(acknowledgement, pack);
}

function prefixed(
	prefix: Uint8Array<ArrayBuffer>,
	rest: ReadableStream<Uint8Array<ArrayBuffer>>,
): ReadableStream<Uint8Array<ArrayBuffer>> {
	const reader = rest.getReader();
	let sent = false;
	return new ReadableStream({
		async pull(controller) {
			if (!sent) {
				sent = true;
				controller.enqueue(prefix);
				return;
			}
			const { done, value } = await reader.read();
			if (done) controller.close();
			else controller.enqueue(value);
		},
		cancel: (reason) => reader.cancel(reason),
	});
}

/**
 * `POST …/git-upload-pack` — serve a clone/fetch. Authorization is the
 * caller's job. Negotiation is client-driven (no multi_ack advertised):
 * "have" batches without "done" get a bare NAK; the final batch gets the
 * packfile, side-band-64k framed when the client asked for it.
 *
 * Only objects reachable from the repository's refs are served: a want that
 * isn't a ref tip must be an ancestor of one ("not our ref" otherwise), so a
 * force-pushed-away commit still sitting in a pack can't be fetched by id.
 *
 * A fetch with haves reads only the client's commit ancestry plus the trees
 * of the boundary commits (the haves the new history builds on) — not every
 * tree the client already has.
 *
 * The pack is a stream, never held whole. Fast path: a fresh clone (no
 * haves) of a repo consolidated down to a single pack, with no loose
 * objects, streams that pack's bytes from storage — skipping the O(objects)
 * traversal entirely. Otherwise the wanted objects' stored entries are
 * copied, in order, into a new pack as it is read.
 */
export async function handleUploadPack(
	repo: Repo,
	body: Uint8Array,
	options?: UploadPackOptions,
	hooks?: HttpHooks,
): Promise<StreamedGitHttpResult> {
	const request = parseUploadPackRequest(body);
	if (request.invalid) {
		return errorResult("upload-pack: protocol error, malformed object id");
	}
	const { wants, haves, done, capabilities } = request;
	const framed =
		capabilities.includes("side-band-64k") ||
		capabilities.includes("side-band");

	if (wants.length === 0 || (haves.length > 0 && !done)) {
		return result(concat(pktLine("NAK\n")));
	}

	const { refs } = await runStep(hooks, "listAllRefs", () =>
		listAllRefs(repo, "HEAD"),
	);
	const tips = new Set(refs.map((ref) => ref.oid));
	const untipped = wants.filter((oid) => !tips.has(oid));
	if (untipped.length > 0) {
		const { commits } = await runStep(hooks, "verify wants reachable", () =>
			collectCommitAncestry(repo, [...tips]),
		);
		const missing = untipped.find((oid) => !commits.has(oid));
		if (missing !== undefined) {
			return errorResult(`upload-pack: not our ref ${missing}`);
		}
	}

	if (haves.length === 0) {
		const packKey = await servableSinglePack(repo, wants, hooks);
		if (packKey) {
			const streamed = await streamStoredPack(
				repo,
				packKey,
				framed,
				pktLine("NAK\n"),
			);
			if (streamed) return streamed;
		}
	}

	if (options?.beforeWalk) {
		await runStep(hooks, "beforeWalk", options.beforeWalk);
	}

	const reader = getPackReader(repo);
	let haveSet: Set<string> | undefined;
	// Without multi_ack, the reply to the final batch is "ACK <oid>" for a
	// common commit, or "NAK" when there is none — a NAK makes git print
	// "no common commits" even though the pack below is incremental.
	let commonHave: string | undefined;
	if (haves.length > 0) {
		haveSet = await runStep(hooks, "have boundary", async () => {
			// Everything the client has: its commits' whole ancestry (commits
			// only), plus the full content of the commits our new history
			// builds on. Objects only older commits share may be re-sent —
			// git's own boundary approximation; never anything missing.
			const { commits: clientCommits } = await collectCommitAncestry(
				repo,
				haves,
			);
			commonHave = haves.find((oid) => clientCommits.has(oid));
			const { boundary } = await collectCommitAncestry(
				repo,
				wants,
				clientCommits,
			);
			const boundaryCommits = await readGraphObjects(repo, reader, [
				...boundary,
			]);
			const boundaryTrees = [...boundaryCommits.values()].map(
				(commit) => parseCommitLinks(commit.content).tree,
			);
			const { oids: boundaryObjects } = await collectReachableOids(
				repo,
				boundaryTrees,
				hooks,
				undefined,
				{ verifyBlobs: false },
			);
			return new Set([...clientCommits, ...boundaryObjects]);
		});
	}

	const { oids: wantOids, complete } = await runStep(
		hooks,
		"collectReachableOids(wants)",
		() =>
			collectReachableOids(repo, wants, hooks, haveSet, {
				verifyBlobs: false,
			}),
	);
	if (!complete) {
		return errorResult("upload-pack: repository is missing objects");
	}
	// Boundary oids are recorded as seen by the walk; drop them from the pack.
	const oids = haveSet ? wantOids.filter((oid) => !haveSet.has(oid)) : wantOids;

	let packStream: ReadableStream<Uint8Array<ArrayBuffer>>;
	try {
		({ stream: packStream } = await runStep(
			hooks,
			`stream pack (${oids.length} oids)`,
			() => streamPack(reader, oids, { readLoose: looseReader(repo) }),
		));
	} catch (error) {
		if (error instanceof MissingObjectError) {
			return errorResult("upload-pack: repository is missing objects");
		}
		throw error;
	}
	const ack = pktLine(commonHave ? `ACK ${commonHave}\n` : "NAK\n");
	return result(sideBandOrRaw(ack, packStream, framed));
}
