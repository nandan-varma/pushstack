/**
 * Copy the objects a commit needs from one repository into another, as one
 * pack. Used for cross-repository pull requests (the base stores the head
 * commit under `refs/pull/<n>/head`) and for syncing a fork from its parent.
 *
 * The walk starts at the commit and stops wherever the destination already
 * has the object: a fork shares its parent's history, so only the fork's own
 * commits and the trees and blobs they changed are copied. "Has" is a
 * destination existence check, which assumes the destination is complete
 * (every object it holds has its whole graph present) — true for any
 * repository this package writes, since pushes and packed writes never store
 * a partial graph.
 *
 * Everything is bounded before anything is copied: the object count, and the
 * inflated bytes, checked against the sizes the pack index already knows, so a
 * huge blob is refused without being loaded. Only commits and trees are read
 * (to find what they name); the copy itself streams the stored pack entries
 * into one new pack, so memory stays at a few MiB however much is copied.
 *
 * Locking: this function takes no lock. The caller must hold the destination's
 * repository lock across this call AND the ref update that makes `headOid`
 * reachable. The pack is written without a `.keep`, so a repack of the
 * destination that runs between the copy and the ref move sees these objects
 * as unreachable and drops them. The source is read without a lock: if it is
 * repacked during the walk the read fails (a missing object) and nothing is
 * written, so a partial graph is never copied. Hold the source's lock as well
 * when that failure would be unacceptable.
 */
import git from "isomorphic-git";
import { GitError } from "../git-errors.js";
import { readGraphObjects } from "../http/reachability.js";
import { rawFs } from "../http/types.js";
import {
	parseCommitLinks,
	parseTagTarget,
	parseTree,
} from "../object-parse.js";
import { getObjectSizes, getObjectTypes } from "../object-size.js";
import { keepFileContent, packFileName } from "../pack-files.js";
import { getPackReader } from "../pack-reader.js";
import { storeStreamedPack } from "../pack-store.js";
import { looseReader, streamPack } from "../pack-writer.js";
import type { Repo } from "./types.js";

export type CopyLimitMetric = "objects" | "bytes";

/** The copy would exceed `maxObjects` or `maxBytes`; nothing was written. */
export class CopyLimitError extends GitError {
	constructor(
		readonly metric: CopyLimitMetric,
		readonly limit: number,
	) {
		super(
			`Too large to copy: more than ${limit} ${metric} are missing from the destination`,
			422,
		);
	}
}

export interface CopyMissingOptions {
	/**
	 * Commits the destination already has, with their whole history. Each is
	 * checked to be a commit present in the destination (a cheap probe, not a
	 * walk of its closure: callers pass only ref tips of the destination, whose
	 * closure the destination holds by its completeness invariant). The walk
	 * stops at them. A have that isn't present is an error and nothing is
	 * written.
	 */
	haves?: readonly string[];
	/** Refuse (with {@link CopyLimitError}) before copying more objects than this. */
	maxObjects: number;
	/** Refuse before copying more inflated bytes than this. */
	maxBytes: number;
	/**
	 * Keep the written pack until this date, for objects no ref names yet (a
	 * read-only comparison): a repack leaves a kept pack in place.
	 */
	keepUntil?: Date;
}

export interface CopyMissingResult {
	/** Objects written into the destination (0 when it already had them all). */
	objects: number;
	/** Their inflated size in bytes. */
	bytes: number;
}

/** Objects per existence/size probe, bounding the probe maps. */
const PROBE_BATCH = 256;

function chunks<T>(items: readonly T[], size: number): T[][] {
	const out: T[][] = [];
	for (let i = 0; i < items.length; i += size) {
		out.push(items.slice(i, i + size));
	}
	return out;
}

type Frontier = Array<
	[oid: string, type: "commit" | "tree" | "blob" | undefined]
>;

/**
 * Copy every object reachable from `headOid` in `src` that `dst` lacks, into
 * one pack in `dst`. The pack is flushed (pack, then its index) before this
 * resolves, so the caller may move a ref to `headOid` afterwards. Throws
 * {@link CopyLimitError} over either cap, and an error if `src` is missing an
 * object its own history names (a corrupt source is never partially copied).
 */
export async function copyMissingObjects(
	src: Repo,
	dst: Repo,
	headOid: string,
	options: CopyMissingOptions,
): Promise<CopyMissingResult> {
	const haves = new Set(options.haves ?? []);
	for (const batch of chunks([...haves], PROBE_BATCH)) {
		const types = await getObjectTypes(dst, batch);
		for (const oid of batch) {
			if (types.get(oid) !== "commit") {
				throw new Error(
					`copyMissingObjects: have ${oid} is not a commit in the destination`,
				);
			}
		}
	}
	const reader = getPackReader(src);
	const seen = new Set<string>([headOid]);
	const wanted: string[] = [];
	let bytes = 0;
	let frontier: Frontier = haves.has(headOid) ? [] : [[headOid, "commit"]];

	while (frontier.length > 0) {
		// Objects the destination already holds are not copied, and neither is
		// anything below them.
		const missing: Frontier = [];
		for (const batch of chunks(frontier, PROBE_BATCH)) {
			const types = await getObjectTypes(
				dst,
				batch.map(([oid]) => oid),
			);
			for (const entry of batch) {
				if (types.get(entry[0]) === null) missing.push(entry);
			}
		}
		if (wanted.length + missing.length > options.maxObjects) {
			throw new CopyLimitError("objects", options.maxObjects);
		}
		for (const batch of chunks(missing, PROBE_BATCH)) {
			const sizes = await getObjectSizes(
				src,
				batch.map(([oid]) => oid),
			);
			for (const [oid] of batch) {
				const size = sizes.get(oid);
				if (size === null || size === undefined) {
					// A loose object: its size is only known once it is read.
					const { object } = await git.readObject({
						...src,
						oid,
						format: "content",
					});
					bytes += (object as Uint8Array).length;
				} else {
					bytes += size;
				}
				if (bytes > options.maxBytes) {
					throw new CopyLimitError("bytes", options.maxBytes);
				}
			}
		}
		wanted.push(...missing.map(([oid]) => oid));

		// Only commits and trees name more objects; a blob is copied unread.
		const readable = missing.filter(([, type]) => type !== "blob");
		const next: Frontier = [];
		const follow = (oid: string, type: Frontier[number][1]) => {
			if (haves.has(oid) || seen.has(oid)) return;
			seen.add(oid);
			next.push([oid, type]);
		};
		for (const batch of chunks(readable, PROBE_BATCH)) {
			const objects = await readGraphObjects(
				src,
				reader,
				batch.map(([oid]) => oid),
			);
			for (const [oid] of batch) {
				const object = objects.get(oid);
				if (!object) {
					throw new Error(`copyMissingObjects: source is missing ${oid}`);
				}
				if (object.type === "commit") {
					const { tree, parents } = parseCommitLinks(object.content);
					follow(tree, "tree");
					for (const parent of parents) follow(parent, "commit");
				} else if (object.type === "tree") {
					for (const entry of parseTree(object.content)) {
						// Gitlinks (submodule commits) live in another repository.
						if (entry.mode === "160000") continue;
						follow(entry.oid, entry.mode === "40000" ? "tree" : "blob");
					}
				} else if (object.type === "tag") {
					follow(parseTagTarget(object.content), undefined);
				}
			}
		}
		frontier = next;
	}

	if (wanted.length === 0) return { objects: 0, bytes: 0 };

	const stored = await storeStreamedPack(
		dst,
		await streamPack(reader, wanted, { readLoose: looseReader(src) }),
	);
	if (options.keepUntil) {
		await rawFs(dst).writeFile(
			`${dst.gitdir}/objects/pack/${packFileName(stored.base, "keep")}`,
			keepFileContent(options.keepUntil),
		);
	}
	return { objects: wanted.length, bytes };
}
