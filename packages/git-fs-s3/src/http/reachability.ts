import git from "isomorphic-git";
import {
	parseCommitLinks,
	parseTagTarget,
	parseTree,
} from "../object-parse.js";
import { getObjectTypes } from "../object-size.js";
import type { Repo } from "../ops/types.js";
import type { IngestedObjectLinks } from "../pack-ingest.js";
import {
	type GitObjectType,
	getPackReader,
	type PackedObject,
	type PackReader,
} from "../pack-reader.js";
import { treeEntryNameProblem } from "./fsck.js";
import type { HttpHooks } from "./types.js";

export interface ReachabilityResult {
	oids: string[];
	/**
	 * False if any object in the graph couldn't be read — repack uses this
	 * (not a raw object-count comparison) to decide whether it's safe to
	 * delete old packs: counts alone can't distinguish "everything read fine"
	 * from "some objects silently failed".
	 */
	complete: boolean;
	/**
	 * With `checkTreeNames`: the first entry, among the trees named there, whose
	 * name git's fsck rejects.
	 */
	invalidTreeEntry?: { tree: string; message: string };
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A read landing in the gap between a repack's new consolidated pack being
 * uploaded and the stale-pack cleanup finishing can transiently miss an
 * object that is not actually lost — it exists in the new pack the whole
 * time; the reader's cached pack listing was just taken mid-transition. One
 * retry after a short delay is enough to observe the consistent listing.
 */
const MISSING_OBJECT_RETRY_DELAY_MS = 200;

/** Objects fetched per round: one batch shares range reads where entries sit close. */
const READ_BATCH = 256;

/**
 * Read `oids` (commits, trees, tags: never blobs) in batches. Packed objects
 * come through the range reader, so entries near each other share one read;
 * anything else (a loose object) goes through isomorphic-git. Absent oids are
 * missing from the result.
 */
export async function readGraphObjects(
	repo: Repo,
	reader: PackReader,
	oids: readonly string[],
): Promise<Map<string, PackedObject>> {
	const found = new Map<string, PackedObject>();
	for (let i = 0; i < oids.length; i += READ_BATCH) {
		const batch = oids.slice(i, i + READ_BATCH);
		for (const [oid, object] of await reader.readObjects(batch)) {
			found.set(oid, object);
		}
		for (const oid of batch) {
			if (found.has(oid)) continue;
			try {
				const { type, object } = await git.readObject({
					...repo,
					oid,
					format: "content",
				});
				found.set(oid, {
					type: type as PackedObject["type"],
					content: new Uint8Array(object as Uint8Array),
				});
			} catch (error) {
				if ((error as { code?: string } | null)?.code !== "NotFoundError") {
					throw error;
				}
			}
		}
	}
	return found;
}

/**
 * Walk the object graph from `startOids`, returning every reachable oid. A
 * missing object is retried once, then reported through `hooks.onWarn` and
 * reflected in `complete: false`.
 *
 * `haveOids` bounds the walk: any oid in this set is assumed already
 * verified (it was reachable from a ref that existed before this call) and
 * is recorded in `seen` without being read or descended into. Without a
 * boundary, every call re-walks the *entire* history from scratch — for
 * receive-pack validation (see receive-pack.ts) that means every push pays
 * for reading every object in the repo, not just the ones it introduced,
 * and one transient read failure anywhere in that whole history rejects an
 * otherwise-valid push.
 *
 * Commits, trees and tags are read once each, a level of the graph at a time
 * and in batches. Blobs have no children and are never read: with
 * `verifyBlobs` (the default) their presence and type are checked in one
 * batch from object headers (`getObjectTypes`); `verifyBlobs: false` skips
 * even that — for callers that copy every blob themselves afterwards anyway,
 * like upload-pack. Leave it true wherever the walk *is* the existence check
 * (receive-pack, repack).
 */
export async function collectReachableOids(
	repo: Repo,
	startOids: string[],
	hooks?: HttpHooks,
	haveOids?: ReadonlySet<string> | readonly string[],
	options?: {
		verifyBlobs?: boolean;
		/**
		 * Oids of trees whose entry names must pass git's fsck rules: the trees
		 * a push just stored. The walk also reads older trees it reaches through
		 * them; those were accepted by earlier pushes, so a bad name there is
		 * not this push's fault and is skipped, not reported.
		 */
		checkTreeNames?: ReadonlySet<string>;
		/**
		 * Objects and parsed links from a pack this push just stored. Their type
		 * and existence are already known, so walking through them costs storage
		 * reads only for objects outside it (older packs).
		 */
		incoming?: {
			types: ReadonlyMap<string, GitObjectType>;
			links: ReadonlyMap<string, IngestedObjectLinks> | null;
		};
		/**
		 * Objects outside the incoming pack are already stored by an earlier
		 * accepted push. Verify the first one the walk reaches exists (and, for a
		 * tree entry, is a blob) but do not descend into its history: re-reading
		 * a long ancestry on every push is what let a push outlive its publish
		 * lease. Only receive-pack sets this; repack and direct callers need the
		 * full reachable set.
		 */
		trustStored?: boolean;
	},
): Promise<ReachabilityResult> {
	const verifyBlobs = options?.verifyBlobs ?? true;
	const incoming = options?.incoming;
	const have = haveOids instanceof Set ? haveOids : new Set(haveOids ?? []);
	const seen = new Set<string>();
	const scheduled = new Set<string>();
	const blobs: string[] = [];
	let complete = true;
	let invalidTreeEntry: ReachabilityResult["invalidTreeEntry"];
	const reader = getPackReader(repo);

	let frontier: Array<[string, string | undefined]> = startOids.map((oid) => [
		oid,
		undefined,
	]);
	while (frontier.length > 0) {
		const toRead: string[] = [];
		const localNext: Array<[string, string | undefined]> = [];
		for (const [oid, type] of frontier) {
			if (scheduled.has(oid)) continue;
			scheduled.add(oid);
			if (have.has(oid)) {
				seen.add(oid);
				continue;
			}
			const incomingType = incoming?.types.get(oid);
			if (incomingType === "blob") {
				// Ingest hashed and resolved every incoming object's bytes.
				seen.add(oid);
				continue;
			}
			const links = incomingType ? incoming?.links?.get(oid) : undefined;
			if (links) {
				seen.add(oid);
				if (links.type === "commit") {
					localNext.push([links.tree, "tree"]);
					for (const parent of links.parents) {
						localNext.push([parent, "commit"]);
					}
				} else if (links.type === "tree") {
					for (const entry of links.entries) {
						localNext.push([entry.oid, entry.kind]);
					}
				} else {
					localNext.push([links.target, undefined]);
				}
				continue;
			}
			if (type === "blob") {
				// Recorded once verified: a missing blob must never count as reachable.
				if (verifyBlobs) blobs.push(oid);
				else seen.add(oid);
				continue;
			}
			toRead.push(oid);
		}
		let objects = await readGraphObjects(repo, reader, toRead);
		let missing = toRead.filter((oid) => !objects.has(oid));
		if (missing.length > 0) {
			await delay(MISSING_OBJECT_RETRY_DELAY_MS);
			await reader.refresh();
			const retried = await readGraphObjects(repo, reader, missing);
			objects = new Map([...objects, ...retried]);
			missing = toRead.filter((oid) => !objects.has(oid));
		}
		for (const oid of missing) {
			complete = false;
			hooks?.onWarn?.(`missing object ${oid}`, new Error("not stored"));
		}

		const next: Array<[string, string | undefined]> = localNext;
		for (const oid of toRead) {
			const object = objects.get(oid);
			if (!object) continue;
			seen.add(oid);
			if (options?.trustStored && !incoming?.types.has(oid)) continue;
			if (object.type === "commit") {
				const { tree, parents } = parseCommitLinks(object.content);
				next.push([tree, "tree"]);
				for (const parent of parents) next.push([parent, "commit"]);
			} else if (object.type === "tree") {
				for (const entry of parseTree(object.content)) {
					if (options?.checkTreeNames?.has(oid) && !invalidTreeEntry) {
						const problem = treeEntryNameProblem(entry.path);
						if (problem) {
							invalidTreeEntry = {
								tree: oid,
								message: `object ${oid}: ${problem.id}: ${problem.message}`,
							};
						}
					}
					// Gitlinks (submodules, mode 160000) point at commits in another
					// repository; git never stores them here, so following one would
					// report a "missing" object and fail every walk over that history.
					if (entry.mode === "160000") continue;
					next.push([entry.oid, entry.mode === "40000" ? "tree" : "blob"]);
				}
			} else if (object.type === "tag") {
				next.push([parseTagTarget(object.content), undefined]);
			}
		}
		frontier = next;
	}

	const missingBlobs = await missingStoredBlobs(repo, blobs, hooks);
	for (const oid of blobs) if (!missingBlobs.has(oid)) seen.add(oid);
	if (missingBlobs.size > 0) complete = false;
	return { oids: Array.from(seen), complete, invalidTreeEntry };
}

/**
 * The oids in `oids` not stored as blobs — read from object headers, never
 * inflating a body (content was hashed when its pack was indexed). Missing
 * ones get the walk's one delayed retry, then are reported through `onWarn`.
 */
async function missingStoredBlobs(
	repo: Repo,
	oids: string[],
	hooks?: HttpHooks,
): Promise<Set<string>> {
	let missing = oids;
	for (let attempt = 0; attempt < 2 && missing.length > 0; attempt++) {
		if (attempt > 0) await delay(MISSING_OBJECT_RETRY_DELAY_MS);
		const types = await getObjectTypes(repo, missing);
		missing = missing.filter((oid) => types.get(oid) !== "blob");
	}
	for (const oid of missing) {
		hooks?.onWarn?.(`missing object ${oid}`, new Error("not a stored blob"));
	}
	return new Set(missing);
}

/**
 * Commit-only ancestry walk: every commit reachable from `startOids`
 * (annotated tags peeled), stopping at — and not descending into — commits in
 * `stopAt`. Reads commit objects only, never trees or blobs, so it costs a
 * fraction of {@link collectReachableOids} over the same history. Start oids
 * that don't exist (or aren't commits/tags) are skipped. Returns the commits
 * walked and the `stopAt` commits the walk ran into.
 */
export async function collectCommitAncestry(
	repo: Repo,
	startOids: readonly string[],
	stopAt?: ReadonlySet<string>,
): Promise<{ commits: Set<string>; boundary: Set<string> }> {
	const commits = new Set<string>();
	const boundary = new Set<string>();
	const queued = new Set<string>(startOids);
	const reader = getPackReader(repo);
	let frontier = [...new Set(startOids)];
	while (frontier.length > 0) {
		const toRead: string[] = [];
		for (const oid of frontier) {
			if (stopAt?.has(oid)) boundary.add(oid);
			else toRead.push(oid);
		}
		const objects = await readGraphObjects(repo, reader, toRead);
		const next: string[] = [];
		const enqueue = (oid: string) => {
			if (!queued.has(oid)) {
				queued.add(oid);
				next.push(oid);
			}
		};
		for (const oid of toRead) {
			const object = objects.get(oid);
			if (object?.type === "tag") {
				enqueue(parseTagTarget(object.content));
			} else if (object?.type === "commit") {
				commits.add(oid);
				for (const parent of parseCommitLinks(object.content).parents) {
					enqueue(parent);
				}
			}
		}
		frontier = next;
	}
	return { commits, boundary };
}
