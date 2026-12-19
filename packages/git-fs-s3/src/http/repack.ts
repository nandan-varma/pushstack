/**
 * Pack consolidation: merge all packs into one, copying the stored (possibly
 * deltified) entries of every reachable object as a stream. Memory stays at a
 * few MiB however large the repository is.
 *
 * Edge-compatible: Web Streams and Uint8Array throughout — no node:crypto,
 * node:zlib, or Buffer.
 */

import git from "isomorphic-git";
import { isAbsentError, isNotFoundError } from "../git-errors.js";
import { listPullHeadRefNames } from "../ops/branch.js";
import type { Repo } from "../ops/types.js";
import {
	keepFileContent,
	keepUntilOf,
	type PackFileName,
	packFileName,
	parsePackDirectory,
} from "../pack-files.js";
import { readPackIndex } from "../pack-index.js";
import { getPackReader, type PackInfo } from "../pack-reader.js";
import { storeStreamedPack } from "../pack-store.js";
import { looseReader, streamPack } from "../pack-writer.js";
import { invalidatePackedObjects } from "../packed-objects-fs.js";
import { pullHeadRefName } from "../refs.js";
import { collectReachableOids } from "./reachability.js";
import { type HttpHooks, rawFs } from "./types.js";

/**
 * Default repack threshold. Consolidating is O(total repo object count) —
 * so paying it on every push makes push latency grow with repo size forever.
 */
export const REPACK_PACK_COUNT_THRESHOLD = 4;

async function readPackDirectory(repo: Repo): Promise<PackFileName[]> {
	// An empty repository has no pack directory; any other listing failure
	// must fail the repack, not read as "nothing to consolidate" (#92).
	const entries = await rawFs(repo)
		.readdir(`${repo.gitdir}/objects/pack`)
		.catch((error: unknown) => {
			if (isAbsentError(error)) return [] as string[];
			throw error;
		});
	return parsePackDirectory(entries);
}

/**
 * Every `.keep` in the listing, by pack base name: its `keep-until` date, or
 * `null` for any other content (kept indefinitely, as git does).
 */
async function readKeeps(
	repo: Repo,
	files: PackFileName[],
): Promise<Map<string, Date | null>> {
	const fsp = rawFs(repo);
	const keeps = await Promise.all(
		files
			.filter((file) => file.kind === "keep")
			.map(async (file) => {
				const content = await fsp.readFile(
					`${repo.gitdir}/objects/pack/${file.name}`,
				);
				const until = keepUntilOf(
					typeof content === "string"
						? content
						: new TextDecoder().decode(content),
				);
				return [file.base, until] as const;
			}),
	);
	return new Map(keeps);
}

/** Base names of packs a `.keep` still protects at `now`. */
async function keptPackBases(
	repo: Repo,
	files: PackFileName[],
	now: Date,
): Promise<Set<string>> {
	const kept = new Set<string>();
	for (const [base, until] of await readKeeps(repo, files)) {
		if (until === null || until > now) kept.add(base);
	}
	return kept;
}

/** Delete pack files, indexes first: a reader sees a whole pack or none of it. */
async function unlinkPackFiles(repo: Repo, files: PackFileName[]) {
	const fsp = rawFs(repo);
	const packDir = `${repo.gitdir}/objects/pack`;
	const unlinkAll = (some: PackFileName[]) =>
		Promise.all(
			some.map((file) => fsp.unlink(`${packDir}/${file.name}`).catch(() => {})),
		);
	await unlinkAll(files.filter((file) => file.kind === "idx"));
	await unlinkAll(files.filter((file) => file.kind !== "idx"));
	invalidatePackedObjects(repo);
}

/**
 * Write one pack holding every object of `packs` (streamed, stored deltas
 * kept) and delete them. Returns the gitdir-relative paths removed.
 */
async function mergePacks(
	repo: Repo,
	packs: readonly PackInfo[],
	listed: readonly PackFileName[],
): Promise<{ base: string; stale: string[] }> {
	const oids = new Set<string>();
	for (const pack of packs) {
		const entries = readPackIndex(pack.idx);
		if (!entries) throw new Error(`repack: unreadable index for ${pack.base}`);
		for (const entry of entries) oids.add(entry.oid);
	}
	const wanted = [...oids];
	const stored = await storeStreamedPack(
		repo,
		await streamPack(getPackReader(repo), wanted, {
			readLoose: looseReader(repo),
		}),
	);
	if (stored.objectCount !== wanted.length) {
		throw new Error("repack: merged pack is missing objects");
	}
	const bases = new Set(packs.map((pack) => pack.base));
	const stale = listed.filter(
		(file) => bases.has(file.base) && file.base !== stored.base,
	);
	await unlinkPackFiles(repo, stale);
	return {
		base: stored.base,
		stale: stale.map((file) => `objects/pack/${file.name}`),
	};
}

/**
 * The smallest packs to roll up so the rest form a geometric progression (each
 * pack at least twice the objects of all smaller ones together), as
 * `git repack --geometric=2` picks them. Rolling up only the small end keeps a
 * push's repack cost proportional to recent writes, not to the repository.
 */
export function geometricRollup<T extends { count: number }>(
	packs: readonly T[],
): T[] {
	const sorted = [...packs].sort((a, b) => a.count - b.count);
	let split = 0;
	for (let i = sorted.length - 1; i > 0; i--) {
		if ((sorted[i] as T).count < 2 * (sorted[i - 1] as T).count) {
			split = i + 1;
			break;
		}
	}
	let total = 0;
	for (let i = 0; i < split; i++) total += (sorted[i] as T).count;
	while (split < sorted.length && (sorted[split] as T).count < 2 * total) {
		total += (sorted[split] as T).count;
		split++;
	}
	return split < 2 ? [] : sorted.slice(0, split);
}

/**
 * Merge unexpired `keep-until` packs into one once `threshold` of them have
 * accumulated: objects written ahead of any ref (each its own small pack)
 * would otherwise pile up — every read lists and loads every index — until
 * their keeps expire. The merged pack keeps until the latest expiry among
 * them (at least `keepUntil`). Reads only the kept packs. Returns the
 * gitdir-relative paths it removed. Callers hold the repository lock.
 */
export async function consolidateKeptPacks(
	repo: Repo,
	options: { threshold: number; keepUntil: Date; now?: Date },
): Promise<string[]> {
	const now = options.now ?? new Date();
	const listed = await readPackDirectory(repo);
	const live = [...(await readKeeps(repo, listed))].filter(
		(entry): entry is [string, Date] => entry[1] !== null && entry[1] > now,
	);
	if (live.length < options.threshold) return [];

	const bases = new Set(live.map(([base]) => base));
	const packs = (await getPackReader(repo).refresh()).filter((pack) =>
		bases.has(pack.base),
	);
	if (packs.length !== bases.size) {
		throw new Error("consolidate: a kept pack has no index");
	}
	const merged = await mergePacks(repo, packs, listed);
	const until = new Date(
		Math.max(
			options.keepUntil.getTime(),
			...live.map(([, date]) => date.getTime()),
		),
	);
	await rawFs(repo).writeFile(
		`${repo.gitdir}/objects/pack/${packFileName(merged.base, "keep")}`,
		keepFileContent(until),
	);
	return merged.stale;
}

export interface RepackOptions {
	/** Skip repacking below this many accumulated (unkept) packs. Default 4. */
	threshold?: number;
	/** The time `.keep` expiries are checked against (default: now). */
	now?: Date;
	/**
	 * The entries of `objects/pack` as the caller knows them to be right now,
	 * to skip the listing. Only for a caller that holds the repository lock and
	 * listed the directory itself earlier in the same span (a push does, and
	 * adds the pack it stored); a stale list would repack the wrong set.
	 */
	packDirectory?: readonly string[];
}

/**
 * Consolidate all pack files into one, returning the gitdir-relative paths
 * of the old .pack/.idx files it removed — after syncing the new pack to any
 * secondary storage, delete those same paths there too.
 *
 * A failure rejects rather than being swallowed: whether a failed
 * consolidation is fatal depends on the caller — a post-write repack must
 * not fail an already-durable write, an explicit maintenance repack must
 * report its failure — so the decision belongs at the call site. Leaving a
 * failed run behind is safe (an unconsolidated repo still reads correctly),
 * which is what lets those callers treat it as best-effort.
 */
export async function repackRepository(
	repo: Repo,
	options?: RepackOptions,
	hooks?: HttpHooks,
): Promise<string[]> {
	const threshold = options?.threshold ?? REPACK_PACK_COUNT_THRESHOLD;
	const _fsp = rawFs(repo);
	const listed = options?.packDirectory
		? parsePackDirectory([...options.packDirectory])
		: await readPackDirectory(repo);
	// Kept packs stay as they are, so they don't count towards the threshold:
	// counting them would repack on every write while a keep lasts.
	const kept = await keptPackBases(repo, listed, options?.now ?? new Date());
	const unkept = listed.filter(
		(file) => file.kind === "pack" && !kept.has(file.base),
	);
	if (unkept.length < threshold) {
		return [];
	}
	const unkeptBases = new Set(unkept.map((file) => file.base));
	const candidates = (await getPackReader(repo).refresh()).filter((pack) =>
		unkeptBases.has(pack.base),
	);
	const rollup = geometricRollup(candidates);
	if (threshold > 0 && rollup.length < 2) return [];
	if (threshold > 0 && rollup.length < candidates.length) {
		return (await mergePacks(repo, rollup, listed)).stale;
	}

	// Pull head refs are roots too: a pull request's head commit lives only in
	// this repository (its fork's objects were copied in), so dropping it would
	// lose the PR's history. They are not advertised to clients (info-refs).
	const [branches, tags, pulls] = await Promise.all([
		git.listBranches(repo),
		git.listTags(repo),
		listPullHeadRefNames(repo),
	]);
	const refNames = [
		...branches.map((b) => `refs/heads/${b}`),
		...tags.map((t) => `refs/tags/${t}`),
		...pulls,
	];
	const tipOids = (
		await Promise.all(
			refNames.map(async (ref) => {
				try {
					return await git.resolveRef({ ...repo, ref });
				} catch (error) {
					// Only a ref that genuinely vanished between list and resolve
					// (nothing reachable from it is worth keeping) may be skipped.
					// Swallowing the rest would drop that ref's history from the
					// consolidated pack and then delete the packs that still held it —
					// leaving the ref dangling after a transient read failure (#91).
					if (isNotFoundError(error)) return null;
					throw error;
				}
			}),
		)
	).filter((oid): oid is string => oid !== null);
	if (tipOids.length === 0) return [];

	// Blobs aren't read here: indexPack below re-hashes every object the
	// new pack holds and the reachable-set check rejects a pack missing any,
	// so inflating every blob in history during the walk too would only
	// double the cost.
	const { oids: reachable, complete } = await collectReachableOids(
		repo,
		tipOids,
		hooks,
		undefined,
		{ verifyBlobs: false },
	);
	if (!complete || reachable.length === 0) return [];

	// Entries are copied as stored (deltas kept) while the pack streams out; a
	// delta whose base is not reachable is written whole instead. Everything
	// the new pack holds was verified when it was first indexed.
	const stored = await storeStreamedPack(
		repo,
		await streamPack(getPackReader(repo), reachable, {
			readLoose: looseReader(repo),
		}),
	);
	const newBase = stored.base;
	if (stored.objectCount !== reachable.length) {
		throw new Error("repack: new pack is missing reachable objects — aborting");
	}

	// An expired `.keep` goes with its pack; unreachable objects in it are
	// dropped now, as git's gc drops them after its grace period.
	const stale = (await readPackDirectory(repo)).filter(
		(file) => file.base !== newBase && !kept.has(file.base),
	);
	// Indexes first: readers find packs through their .idx, so a reader
	// listing mid-cleanup sees either a complete old pack or none of it.
	await unlinkPackFiles(repo, stale);
	return stale.map((file) => `objects/pack/${file.name}`);
}

/**
 * Delete `refs/pull/<n>/head` and consolidate straight away, so no pack keeps
 * objects only that head named: the single-pack clone fast path serves a lone
 * pack verbatim and trusts it to hold nothing outside the advertised refs.
 * Callers hold the repository lock. Returns the removed pack paths, as
 * {@link repackRepository} does.
 */
export async function deletePullHead(
	repo: Repo,
	number: number,
	hooks?: HttpHooks,
): Promise<string[]> {
	await git.deleteRef({ ...repo, ref: pullHeadRefName(number) });
	return repackRepository(repo, { threshold: 0 }, hooks);
}
