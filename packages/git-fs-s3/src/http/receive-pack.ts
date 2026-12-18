import git from "isomorphic-git";
import { concat, decodeAscii, decodeUtf8 } from "../edge-utils.js";
import {
	GitInvalidRequestError,
	isAbsentError,
	isNotFoundError,
} from "../git-errors.js";
import {
	getPromisesFs,
	hasRecursiveFileLister,
	listAllRefNames,
	refCollisionIn,
	resolveLooseRefFast,
} from "../ops/branch.js";
import type { Repo } from "../ops/types.js";
import {
	type IngestedPack,
	IngestFormatError,
	IngestLimitError,
	type IngestLimits,
	ingestPack,
} from "../pack-ingest.js";
import { getPackReader } from "../pack-reader.js";
import type { PublishLease } from "../ref-store.js";
import { isSafeFullRefName } from "../refs.js";
import { findInvalidTree } from "./fsck.js";
import {
	FLUSH,
	pktLine,
	sideBandPackfile,
	sideBandProgress,
} from "./pkt-line.js";
import { collectReachableOids } from "./reachability.js";
import { type RepackOptions, repackRepository } from "./repack.js";
import { type GitHttpResult, type HttpHooks, rawFs, runStep } from "./types.js";

const ZERO_OID = "0".repeat(40);
const OID_RE = /^[0-9a-f]{40}$/;

export interface RefUpdateCommand {
	oldOid: string;
	newOid: string;
	refName: string;
}

export interface RefUpdateResult {
	refName: string;
	ok: boolean;
	reason?: string;
}

/** A caller's refusal of one ref update, before anything is written. */
export interface RefUpdateVeto {
	refName: string;
	/** The `ng` reason the client reports, e.g. "protected branch hook declined". */
	reason: string;
	/** Lines the client prints on the sideband before the report. */
	messages: string[];
}

export interface ParsedReceivePack {
	refUpdates: RefUpdateCommand[];
	packData: Uint8Array;
	/** Capabilities the client asked for on its first command line. */
	capabilities: string[];
}

/** A receive-pack request whose pack has not been read: it streams in. */
export interface StreamedReceivePack {
	refUpdates: RefUpdateCommand[];
	/** The raw PACK bytes, or null for a push that sends none (only deletions). */
	pack: ReadableStream<Uint8Array> | null;
	capabilities: string[];
	/**
	 * Read and discard what is left of the request body, up to `maxBytes`: a
	 * client still uploading when the server answers sees a broken pipe instead
	 * of the rejection message.
	 */
	drain?: (maxBytes: number) => Promise<void>;
}

/** One command line: `<old> <new> <ref>` (the first also carries capabilities). */
function addCommand(
	line: string,
	state: { refUpdates: RefUpdateCommand[]; capabilities?: string[] },
): void {
	// The first command line carries NUL-separated capabilities.
	const [command, caps] = line.replace(/\n$/, "").split("\0");
	if (state.capabilities === undefined) {
		state.capabilities = (caps ?? "").split(" ").filter(Boolean);
	}
	const [oldOid, newOid, refName] = (command ?? "").split(" ");
	// A command whose oids aren't 40 lowercase hex digits is dropped — it can
	// never be applied, and its oids would otherwise reach object-path lookups.
	if (
		oldOid &&
		newOid &&
		refName &&
		OID_RE.test(oldOid) &&
		OID_RE.test(newOid)
	) {
		state.refUpdates.push({ oldOid, newOid, refName });
	}
}

/**
 * Split a buffered receive-pack body: pkt-line ref commands, flush, then raw
 * PACK. For callers that already hold the whole body; the Worker streams it
 * through {@link readReceivePackCommands} instead.
 */
export function parseReceivePackBody(body: Uint8Array): ParsedReceivePack {
	const state: { refUpdates: RefUpdateCommand[]; capabilities?: string[] } = {
		refUpdates: [],
	};
	let pos = 0;
	while (pos + 4 <= body.length) {
		const len = Number.parseInt(decodeAscii(body.subarray(pos, pos + 4)), 16);
		if (len === 0) {
			pos += 4;
			break;
		}
		if (len < 4) break;
		addCommand(decodeUtf8(body.subarray(pos + 4, pos + len)), state);
		pos += len;
	}
	return {
		refUpdates: state.refUpdates,
		packData: body.subarray(pos),
		capabilities: state.capabilities ?? [],
	};
}

/** Commands are a few hundred bytes; a megabyte covers thousands of refs. */
const MAX_COMMAND_BYTES = 1024 * 1024;

/**
 * Read the pkt-line ref commands off the front of a receive-pack request and
 * leave the rest — the pack — as a stream, so nothing but the commands is ever
 * buffered.
 */
export async function readReceivePackCommands(
	body: ReadableStream<Uint8Array>,
	options?: { maxCommandBytes?: number },
): Promise<StreamedReceivePack> {
	const max = options?.maxCommandBytes ?? MAX_COMMAND_BYTES;
	const reader = body.getReader();
	const state: { refUpdates: RefUpdateCommand[]; capabilities?: string[] } = {
		refUpdates: [],
	};
	let buffer: Uint8Array = new Uint8Array(0);
	let ended = false;
	const fill = async (needed: number): Promise<boolean> => {
		while (buffer.length < needed) {
			if (ended) return false;
			const { done, value } = await reader.read();
			if (done) {
				ended = true;
				return false;
			}
			buffer = buffer.length === 0 ? value : concat(buffer, value);
			if (buffer.length > max && needed > max) {
				throw new GitInvalidRequestError("receive-pack commands are too large");
			}
		}
		return true;
	};
	let consumed = 0;
	for (;;) {
		if (!(await fill(4))) break;
		const len = Number.parseInt(decodeAscii(buffer.subarray(0, 4)), 16);
		if (len === 0) {
			buffer = buffer.subarray(4);
			break;
		}
		if (Number.isNaN(len) || len < 4) {
			throw new GitInvalidRequestError("malformed receive-pack command");
		}
		consumed += len;
		if (consumed > max) {
			throw new GitInvalidRequestError("receive-pack commands are too large");
		}
		if (!(await fill(len))) {
			throw new GitInvalidRequestError("truncated receive-pack command");
		}
		addCommand(decodeUtf8(buffer.subarray(4, len)), state);
		buffer = buffer.subarray(len);
	}
	// A deletion-only push sends no pack at all.
	if (buffer.length === 0 && !ended) {
		const { done, value } = await reader.read();
		if (done) ended = true;
		else buffer = value;
	}
	if (buffer.length === 0 && ended) {
		return {
			refUpdates: state.refUpdates,
			pack: null,
			capabilities: state.capabilities ?? [],
		};
	}
	let head: Uint8Array | null = buffer;
	const pack = new ReadableStream<Uint8Array>({
		async pull(controller) {
			if (head) {
				const first = head;
				head = null;
				controller.enqueue(first);
				return;
			}
			const { done, value } = await reader.read();
			if (done) controller.close();
			else controller.enqueue(value);
		},
		// The caller drains what is left (see applyReceivePack), so cancelling
		// the pack must not cancel the request body underneath it.
		cancel() {},
	});
	return {
		refUpdates: state.refUpdates,
		pack,
		capabilities: state.capabilities ?? [],
		drain: async (maxBytes) => {
			let total = 0;
			try {
				while (total < maxBytes) {
					const { done, value } = await reader.read();
					if (done) return;
					total += value.byteLength;
				}
			} finally {
				await reader.cancel().catch(() => {});
			}
		},
	};
}

export async function ensureRepoInitialized(
	repo: Repo,
	defaultBranch: string,
): Promise<void> {
	if (repo.refStore) {
		await repo.refStore.init(defaultBranch);
		return;
	}
	const fsp = rawFs(repo);
	try {
		await fsp.stat(`${repo.gitdir}/HEAD`);
	} catch (error) {
		// Only a genuinely missing HEAD means "not initialized". Any other probe
		// failure must reject the push rather than fall through to init on a
		// repo that is merely unreadable right now (#91).
		if ((error as { code?: string } | null)?.code !== "ENOENT") throw error;
		await fsp.mkdir(repo.gitdir, { recursive: true }).catch(() => {});
		await git.init({ ...repo, dir: repo.gitdir, defaultBranch, bare: true });
	}
}

/** The bytes of `data` as a single-chunk stream. */
function streamOf(data: Uint8Array): ReadableStream<Uint8Array> {
	return new ReadableStream({
		start(controller) {
			if (data.byteLength > 0) controller.enqueue(data);
			controller.close();
		},
	});
}

/**
 * The limits a push is held to unless the caller sets its own: what a Worker
 * isolate can index without holding the pack in memory.
 */
export const DEFAULT_INGEST_LIMITS: IngestLimits = {
	maxPackBytes: 32 * 1024 * 1024,
	maxObjects: 20_000,
	maxObjectBytes: 32 * 1024 * 1024,
	maxInflatedBytes: 256 * 1024 * 1024,
};

export async function indexIncomingPack(
	repo: Repo,
	packData: Uint8Array,
	hooks?: HttpHooks,
): Promise<string[]> {
	if (packData.length < 4) return [];
	const stored = await runStep(hooks, "index incoming pack", () =>
		ingestPack(repo, streamOf(packData), DEFAULT_INGEST_LIMITS, hooks),
	);
	return [stored.packKey, stored.idxKey];
}

/**
 * Validate a ref name and compare-and-swap it against its claimed current
 * oid. Returns the failure result to report if either check fails, or
 * `null` when both pass — shared by the preflight check (`validateRefUpdates`,
 * run before the possibly-slow pack indexing/graph-walk work, purely to
 * avoid doing that work for an update already doomed to fail) and the real
 * atomicity guarantee (`applyRefUpdates`, run again right before writing,
 * since a concurrent push could have moved the ref in the time that work
 * took).
 */
async function checkRefCas(
	repo: Repo,
	refName: string,
	oldOid: string,
): Promise<RefUpdateResult | null> {
	if (!isSafeFullRefName(refName)) {
		return { refName, ok: false, reason: "invalid ref name" };
	}
	let currentOid: string;
	try {
		currentOid = await git.resolveRef({ ...repo, ref: refName });
	} catch (error) {
		// A ref that doesn't resolve yet is exactly what creating one looks
		// like (oldOid === ZERO_OID), so only a genuine not-found maps to
		// ZERO_OID. Any other read failure must reject the push: this CAS is
		// the only protection against `force: true` in applyRefUpdates, so
		// swallowing it would let a stale create claim overwrite a ref another
		// writer has since moved (see #91).
		if (!isNotFoundError(error)) throw error;
		currentOid = ZERO_OID;
	}
	return currentOid === oldOid
		? null
		: {
				refName,
				ok: false,
				reason: "non-fast-forward, ref updated by another push",
			};
}

/**
 * Every ref's full name, from one listing. On an object store that is a
 * single recursive LIST of `refs/` (plus a read of `packed-refs`, which is
 * free for a gitdir registered as never having one); otherwise it falls back
 * to isomorphic-git's directory walk. A push derives the tips to validate
 * against and the file/directory collision set from this one snapshot instead
 * of listing refs three separate ways. The caller holds the repository lock,
 * so nothing else moves a ref between the snapshot and the writes; the
 * compare-and-swap in {@link applyRefUpdates} still re-reads every ref it
 * updates.
 */
async function snapshotRefNames(repo: Repo): Promise<string[]> {
	const promises = getPromisesFs(repo.fs);
	if (!hasRecursiveFileLister(repo.fs) || !promises) {
		return listAllRefNames(repo);
	}
	const [loose, packed] = await Promise.all([
		repo.fs.listFilesRecursively(`${repo.gitdir}/refs`),
		promises
			.readFile(`${repo.gitdir}/packed-refs`, "utf8")
			.then((content) =>
				typeof content === "string" ? content : decodeUtf8(content),
			)
			.catch((error: unknown) => {
				if (isAbsentError(error)) return "";
				throw error;
			}),
	]);
	const names = new Set(loose.map((name) => `refs/${name}`));
	for (const line of packed.split("\n")) {
		const match = /^[0-9a-f]{40} (refs\/.+)$/i.exec(line.trim());
		if (match?.[1]) names.add(match[1]);
	}
	return [...names];
}

/** Every branch/tag tip among `refNames`, as a validation boundary — see its
 * call site in {@link applyReceivePack}. */
async function collectExistingRefTips(
	repo: Repo,
	refNames: readonly string[],
): Promise<Set<string>> {
	const refs = refNames.filter(
		(name) => name.startsWith("refs/heads/") || name.startsWith("refs/tags/"),
	);
	const oids = await Promise.all(
		refs.map(async (ref) => {
			try {
				return await resolveLooseRefFast(repo, ref);
			} catch (error) {
				// A tip that disappeared between list and resolve is a race; dropping
				// it can only widen the walk below (conservative), so skip it. A real
				// read failure must reject the push rather than silently turn a
				// storage error into a spurious "incomplete object graph".
				if (isNotFoundError(error)) return null;
				throw error;
			}
		}),
	);
	return new Set(oids.filter((oid): oid is string => oid !== null));
}

/**
 * The branch HEAD names, or null when HEAD is detached or unborn. A HEAD read
 * that *failed* must reject the push: `validateRefUpdates` reads null as "no
 * default branch to protect", so swallowing a real failure would let a push
 * delete the branch HEAD points at, leaving the repository with no default
 * branch (see #91).
 */
async function currentBranchRef(repo: Repo): Promise<string | null> {
	try {
		return (await git.currentBranch({ ...repo, fullname: true })) ?? null;
	} catch (error) {
		if (!isNotFoundError(error)) throw error;
		return null;
	}
}

async function validateRefUpdates(
	repo: Repo,
	refUpdates: RefUpdateCommand[],
): Promise<RefUpdateResult[]> {
	const headRef = await currentBranchRef(repo);
	const seen = new Set<string>();
	return Promise.all(
		refUpdates.map(async ({ oldOid, newOid, refName }) => {
			// Two commands for one ref can't both be compare-and-swapped.
			if (seen.has(refName)) {
				return { refName, ok: false, reason: "duplicate ref update" };
			}
			seen.add(refName);
			// Same rule as git's receive.denyDeleteCurrent: deleting the
			// branch HEAD names leaves every clone without a default branch.
			if (newOid === ZERO_OID && refName === headRef) {
				return {
					refName,
					ok: false,
					reason: "deletion of the current branch prohibited",
				};
			}
			return (
				(await checkRefCas(repo, refName, oldOid)) ?? { refName, ok: true }
			);
		}),
	);
}

function isCreation({ oldOid, newOid }: RefUpdateCommand): boolean {
	return oldOid === ZERO_OID && newOid !== ZERO_OID;
}

/**
 * Apply ref updates, enforcing compare-and-swap against each command's
 * claimed oldOid. Every client-supplied refName is validated before any
 * filesystem call reads or writes through it.
 */
export async function applyRefUpdates(
	repo: Repo,
	refUpdates: RefUpdateCommand[],
	hooks?: HttpHooks,
	/** Every ref name, when the caller already listed them under the lock. */
	knownRefNames?: readonly string[],
): Promise<RefUpdateResult[]> {
	return runStep(hooks, "apply ref updates", async () => {
		// Listed at most once per push, and not at all when nothing is created:
		// a creation may collide with an existing ref or with another creation
		// in the same push (the later one is refused).
		const taken = [
			...(knownRefNames ??
				(refUpdates.some(isCreation) ? await snapshotRefNames(repo) : [])),
		];
		return Promise.all(
			refUpdates.map(async ({ oldOid, newOid, refName }) => {
				const failure = await checkRefCas(repo, refName, oldOid);
				if (failure) return failure;
				if (oldOid === ZERO_OID && newOid !== ZERO_OID) {
					const collision = refCollisionIn(taken, refName);
					taken.push(refName);
					if (collision) {
						return {
							refName,
							ok: false,
							reason: `cannot lock ref '${refName}': '${collision}' exists`,
						};
					}
				}

				if (newOid === ZERO_OID) {
					try {
						await git.deleteRef({ ...repo, ref: refName });
					} catch (error) {
						// Already gone is the goal state (the CAS just saw it, so this is
						// a concurrent delete). Any other failure means the ref is still
						// there: reporting success would tell the client a deletion
						// happened that didn't, so reject the push instead.
						if (!isNotFoundError(error)) throw error;
					}
				} else {
					// A branch must name a commit; a tag may name anything.
					if (refName.startsWith("refs/heads/")) {
						let type: string;
						try {
							({ type } = await git.readObject({
								...repo,
								oid: newOid,
								format: "content",
							}));
						} catch (error) {
							// A missing object means the pushed oid isn't there — a real
							// rejection. A read failure is not the same thing and must not
							// masquerade as one.
							if (!isNotFoundError(error)) throw error;
							type = "missing";
						}
						if (type !== "commit") {
							return {
								refName,
								ok: false,
								reason: `branch must point at a commit, not a ${type}`,
							};
						}
					}
					await git.writeRef({
						...repo,
						ref: refName,
						value: newOid,
						force: true,
					});
				}
				return { refName, ok: true };
			}),
		);
	});
}

/**
 * The report-status response for a set of ref-update results — empty unless
 * the client asked for `report-status`, and side-band-64k framed when it
 * asked for that (git and isomorphic-git both do; isomorphic-git always
 * demuxes the response as side-band). `unpackError` reports a pack that
 * couldn't be stored or indexed.
 */
export function receivePackResponse(
	results: RefUpdateResult[],
	options?: {
		capabilities?: readonly string[];
		unpackError?: string;
		/** Printed on the sideband before the report, as git's `remote:` lines. */
		messages?: readonly string[];
	},
): GitHttpResult {
	const capabilities = options?.capabilities ?? ["report-status"];
	const report = capabilities.includes("report-status")
		? concat(
				pktLine(
					options?.unpackError
						? `unpack ${options.unpackError}\n`
						: "unpack ok\n",
				),
				...results.map(({ refName, ok, reason }) =>
					pktLine(ok ? `ok ${refName}\n` : `ng ${refName} ${reason}\n`),
				),
				FLUSH,
			)
		: new Uint8Array();
	// Band 2, before the report: git prints each line as `remote: …`. Only a
	// sideband client can read them; it is the only client that gets a report
	// either.
	const notice =
		capabilities.includes("side-band-64k") && options?.messages?.length
			? sideBandProgress(options.messages.map((line) => `${line}\n`).join(""))
			: new Uint8Array();
	const responseBody =
		capabilities.includes("side-band-64k") && report.length > 0
			? concat(notice, sideBandPackfile(report))
			: report;

	return {
		status: 200,
		headers: {
			"Content-Type": "application/x-git-receive-pack-result",
			"Cache-Control": "no-cache",
		},
		body: responseBody,
	};
}

export interface ReceivePackLimits extends IngestLimits {
	/** Packed bytes a repository may hold after the push. */
	maxRepoBytes: number;
	/** Objects a repository may hold after the push. */
	maxRepoObjects: number;
}

export interface ApplyReceivePackOptions {
	/** HEAD's branch when a push initializes an empty repository. */
	defaultBranch: string;
	/**
	 * Repack tuning, or `false` to skip repacking entirely. The returned
	 * `stalePackPaths` are gitdir-relative pack files the repack deleted from
	 * this repo — after syncing to any secondary storage, delete them there
	 * too.
	 */
	repack?: RepackOptions | false;
	/**
	 * Refuse updates before they are applied — the one place a protection rule
	 * can judge a push. Runs after the incoming pack is stored, so a new tip's
	 * ancestry is readable, and before any ref moves.
	 */
	vetRefUpdates?: (
		updates: RefUpdateCommand[],
		repo: Repo,
	) => Promise<RefUpdateVeto[]>;
	/**
	 * What a push and the repository it lands in may hold. A push over any of
	 * these is refused whole, with the reason on the sideband. Defaults to
	 * {@link DEFAULT_INGEST_LIMITS} per push and no repository totals.
	 */
	limits?: Partial<ReceivePackLimits>;
}

/** The outcome of {@link applyReceivePack}. */
export interface ApplyReceivePackResult {
	results: RefUpdateResult[];
	stalePackPaths: string[];
	/** Set when the incoming pack couldn't be stored or indexed. */
	unpackError?: string;
	/** Sideband lines for refusals, for {@link receivePackResponse}. */
	messages?: string[];
}

/** What a push is given: a buffered pack, or one still streaming in. */
export interface ReceivePackInput {
	refUpdates: RefUpdateCommand[];
	packData?: Uint8Array;
	pack?: ReadableStream<Uint8Array> | null;
	drain?: (maxBytes: number) => Promise<void>;
}

/** Request bytes read and discarded after a refusal, so the client sees the answer. */
const DRAIN_BYTES = 128 * 1024 * 1024;

const formatMiB = (bytes: number) => `${bytes / (1024 * 1024)} MiB`;

/** Why a push was refused, in words a developer reads after `remote:`. */
function limitMessage(error: IngestLimitError): string {
	switch (error.kind) {
		case "pack-bytes":
			return `push exceeds the ${formatMiB(error.limit)} limit`;
		case "objects":
			return `push has more than ${error.limit.toLocaleString("en-US")} objects`;
		case "object-bytes":
			return `push contains an object over the ${formatMiB(error.limit)} limit`;
		case "inflated-bytes":
			return `push expands to more than ${formatMiB(error.limit)}`;
	}
}

function refused(
	refUpdates: readonly RefUpdateCommand[],
	reason: string,
	unpackError: string,
): ApplyReceivePackResult {
	return {
		results: refUpdates.map(({ refName }) => ({ refName, ok: false, reason })),
		stalePackPaths: [],
		unpackError,
		messages: [`error: ${unpackError}`],
	};
}

/**
 * The storage half of a push against `repo`: initialize if needed, index the
 * incoming pack, CAS-apply ref updates, then repack when enough packs have
 * accumulated. Serialize concurrent pushes to the same repo externally (the
 * ref store's publish fence); build the HTTP response afterwards with
 * {@link receivePackResponse}.
 *
 * The pack is streamed into storage and indexed on the way, so a push is never
 * held in memory whole. A push that changes nothing must not leak its pack:
 * ref updates only ever fail here (a stale compare-and-swap, a branch pointed
 * at a non-commit, HEAD's branch deleted), so when none of them succeeded the
 * incoming pack is unlinked again — no ref names it, and the threshold repack
 * only runs for accepted pushes, so nothing would ever reclaim it.
 */
export async function applyReceivePack(
	repo: Repo,
	input: ReceivePackInput,
	options: ApplyReceivePackOptions,
	hooks?: HttpHooks,
): Promise<ApplyReceivePackResult> {
	await ensureRepoInitialized(repo, options.defaultBranch);
	const refStore = repo.refStore;
	if (!refStore) {
		return applyReceivePackAfterInit(repo, input, options, hooks);
	}
	let lease: PublishLease;
	try {
		lease = await refStore.beginPublish();
	} catch (error) {
		const reason =
			error instanceof Error ? error.message : "repository is busy";
		await input.drain?.(DRAIN_BYTES);
		return {
			results: input.refUpdates.map(({ refName }) => ({
				refName,
				ok: false,
				reason,
			})),
			stalePackPaths: [],
		};
	}
	try {
		return await applyReceivePackAfterInit(repo, input, options, hooks, lease);
	} finally {
		// No-op after a successful commit cleared the holder; releases the fence
		// on every early rejection or thrown error.
		await refStore.abortPublish(lease.token).catch(() => {});
	}
}

/** Packed bytes and objects the repository holds, from its indexes alone. */
async function repositoryTotals(
	repo: Repo,
): Promise<{ bytes: number; objects: number }> {
	let bytes = 0;
	let objects = 0;
	for (const pack of await getPackReader(repo).refresh()) {
		bytes += pack.size;
		objects += pack.count;
	}
	return { bytes, objects };
}

async function applyReceivePackAfterInit(
	repo: Repo,
	input: ReceivePackInput,
	options: ApplyReceivePackOptions,
	hooks?: HttpHooks,
	lease?: PublishLease,
): Promise<ApplyReceivePackResult> {
	const fsp = rawFs(repo);
	const packDir = `${repo.gitdir}/objects/pack`;
	const limits = { ...DEFAULT_INGEST_LIMITS, ...options.limits };
	// Null when the listing failed for a reason other than the directory being
	// absent: the post-push repack must then list the directory itself.
	const listedPacks = await fsp.readdir(packDir).catch((error: unknown) => {
		if (isAbsentError(error)) return [] as string[];
		hooks?.onWarn?.("receive-pack: listing the pack directory failed", error);
		return null;
	});
	const existingPacks = new Set(listedPacks ?? []);
	const packStream =
		input.pack ??
		(input.packData && input.packData.length >= 4
			? streamOf(input.packData)
			: null);
	let stored: IngestedPack | undefined;
	if (packStream) {
		try {
			stored = await runStep(hooks, "store + index incoming pack", () =>
				ingestPack(repo, packStream, limits, hooks),
			);
		} catch (err) {
			await input.drain?.(DRAIN_BYTES);
			if (err instanceof IngestLimitError) {
				hooks?.onWarn?.("receive-pack: push over a limit", err);
				return refused(input.refUpdates, "push too large", limitMessage(err));
			}
			hooks?.onWarn?.("receive-pack: incoming pack rejected", err);
			if (!(err instanceof IngestFormatError)) throw err;
			return {
				results: input.refUpdates.map(({ refName }) => ({
					refName,
					ok: false,
					reason: "unpacker error",
				})),
				stalePackPaths: [],
				unpackError: "index-pack failed",
			};
		}
	}
	const incomingPackPaths = stored ? [stored.packKey, stored.idxKey] : [];
	const incomingOids: ReadonlySet<string> = new Set(stored?.oids ?? []);
	// A checksum-named pack identical to one already stored must survive the
	// cleanup below. Index first, so readers never see a half-removed pack.
	const removableIncoming = incomingPackPaths
		.filter((path) => !existingPacks.has(path.slice(packDir.length + 1)))
		.sort((a, b) => Number(b.endsWith(".idx")) - Number(a.endsWith(".idx")));
	const discardIncoming = async () => {
		for (const filepath of removableIncoming) {
			await fsp.unlink(filepath).catch(() => {});
		}
	};

	if (stored && (limits.maxRepoBytes || limits.maxRepoObjects)) {
		const totals = await repositoryTotals(repo);
		const overBytes =
			limits.maxRepoBytes !== undefined && totals.bytes > limits.maxRepoBytes;
		const overObjects =
			limits.maxRepoObjects !== undefined &&
			totals.objects > limits.maxRepoObjects;
		if (overBytes || overObjects) {
			await discardIncoming();
			return refused(
				input.refUpdates,
				"repository too large",
				`repository would exceed the ${
					overBytes && limits.maxRepoBytes !== undefined
						? formatMiB(limits.maxRepoBytes)
						: `${(limits.maxRepoObjects ?? 0).toLocaleString("en-US")} object`
				} limit`,
			);
		}
	}

	// Runs after the pack is stored so a new tip's ancestry is readable, and
	// before any ref moves. It judges every command, so a deletion the rule
	// forbids reports its own reason rather than the default branch's. A push
	// whose every update is vetoed keeps git's all-rejected path below: the
	// pack is unlinked, no ref moves and nothing repacks.
	const vetoes = options.vetRefUpdates
		? await options.vetRefUpdates(input.refUpdates, repo)
		: [];
	const vetoed = new Map(vetoes.map((veto) => [veto.refName, veto]));
	const messages = vetoes.flatMap((veto) => veto.messages);
	const updates = input.refUpdates.filter(
		(update) => !vetoed.has(update.refName),
	);
	const preflight = await validateRefUpdates(repo, updates);
	const preflightByRef = new Map(
		preflight.map((result, index) => [updates[index]?.refName ?? "", result]),
	);
	const acceptedUpdates = updates.filter((_, index) => preflight[index]?.ok);
	/** Every command's failure reason, keeping the vetoes already reported. */
	const failed = (reason: string): RefUpdateResult[] =>
		input.refUpdates.map(({ refName }) => {
			const veto = vetoed.get(refName);
			if (veto) return { refName, ok: false, reason: veto.reason };
			const pre = preflightByRef.get(refName);
			return pre && !pre.ok ? pre : { refName, ok: false, reason };
		});

	// Listed at most once, only when the tips or the collision check need it.
	let refNames: string[] | undefined;
	// Every tree the pack holds is name-checked, reachable or not: otherwise an
	// unreferenced bad tree could be stored by one push and referenced by the
	// next, which only checks its own pack.
	const badTree = await findInvalidTree(repo, incomingOids);
	if (badTree) {
		await discardIncoming();
		return {
			results: failed(`fsck error in packed object: ${badTree}`),
			stalePackPaths: [],
		};
	}
	const newTips = updates
		.filter((update) => update.newOid !== ZERO_OID)
		.map((update) => update.newOid);
	if (newTips.length > 0) {
		// Every oid reachable from an existing ref was already accepted by an
		// earlier push — not just the ref(s) this push happens to touch. A
		// brand-new branch (oldOid === ZERO_OID, so it has no pre-image of its
		// own) is the common case this matters for: creating a branch off an
		// existing one is still just one new commit's worth of new objects,
		// and shouldn't cost a walk of the entire repo history to validate.
		refNames = await snapshotRefNames(repo);
		const haveOids = await collectExistingRefTips(repo, refNames);
		for (const update of updates) {
			if (update.oldOid !== ZERO_OID) haveOids.add(update.oldOid);
		}
		const { complete, invalidTreeEntry } = await collectReachableOids(
			repo,
			newTips,
			hooks,
			haveOids,
			// Only the trees this push stored are checked: older trees the walk
			// passes through were accepted by earlier pushes.
			{ checkTreeNames: incomingOids },
		);
		if (invalidTreeEntry) {
			// What `receive.fsckObjects` refuses: names that become path
			// traversal or a nested `.git` in an archive or a checkout.
			await discardIncoming();
			return {
				results: failed(
					`fsck error in packed object: ${invalidTreeEntry.message}`,
				),
				stalePackPaths: [],
			};
		}
		if (!complete) {
			await discardIncoming();
			return {
				results: failed("incomplete object graph"),
				stalePackPaths: [],
			};
		}
	}

	let applied: RefUpdateResult[];
	if (repo.refStore && lease) {
		if (acceptedUpdates.length === 0) {
			applied = [];
		} else {
			const commit = await repo.refStore.commitPublish({
				token: lease.token,
				snapshotGeneration: lease.snapshotGeneration,
				updates: acceptedUpdates.map(({ refName, oldOid, newOid }) => ({
					refName,
					oldOid,
					newOid,
				})),
				...(stored
					? {
							pack: {
								// The manifest keys a pack by its bare checksum, as the pending
								// row the index write recorded does: a "pack-" prefix here would
								// leave that row pending, to be reaped with the pack's objects.
								sha: stored.base.replace(/^pack-/, ""),
								key: stored.packKey,
								size: stored.size,
								objectCount: stored.objectCount,
							},
						}
					: {}),
			});
			applied = commit.results;
		}
	} else {
		applied = await applyRefUpdates(repo, acceptedUpdates, hooks, refNames);
	}
	const appliedByRef = new Map(applied.map((entry) => [entry.refName, entry]));
	const results = input.refUpdates.map(({ refName }) => {
		const veto = vetoed.get(refName);
		if (veto) return { refName, ok: false, reason: veto.reason };
		const pre = preflightByRef.get(refName);
		if (!pre) return { refName, ok: false, reason: "not applied" };
		if (!pre.ok) return pre;
		return appliedByRef.get(refName) ?? pre;
	});
	if (!results.some((result) => result.ok)) {
		await discardIncoming();
		return { results, stalePackPaths: [], messages };
	}
	const repackOptions = options.repack;
	// Reached only when at least one ref update was applied above. Best-effort:
	// the refs have already moved, so a consolidation failure must not turn the
	// push into an error response the client will retry — the refs it pushed are
	// durable, and the next push repacks.
	let stalePackPaths: string[] = [];
	if (repackOptions !== false) {
		// The pack directory is what was listed before indexing plus the pack
		// this push stored: no need to list it again (unless that listing
		// failed, when the repack lists it itself).
		const packDirectory =
			listedPacks === null
				? undefined
				: [
						...existingPacks,
						...incomingPackPaths.map((path) => path.slice(packDir.length + 1)),
					];
		try {
			stalePackPaths = await runStep(hooks, "repack", () =>
				repackRepository(
					repo,
					packDirectory ? { ...repackOptions, packDirectory } : repackOptions,
					hooks,
				),
			);
		} catch (error) {
			hooks?.onWarn?.("repack after push failed (non-fatal)", error);
		}
	}
	return { results, stalePackPaths, messages };
}
