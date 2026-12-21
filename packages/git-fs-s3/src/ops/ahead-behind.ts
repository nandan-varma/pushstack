import { getCommit } from "./history.js";
import type { OpsHooks, Repo } from "./types.js";

export interface AheadBehind {
	/** Commits reachable from head but not from base. */
	ahead: number;
	/** Commits reachable from base but not from head. */
	behind: number;
	/** False when the walk stopped at its commit limit: the counts are lower bounds. */
	complete: boolean;
}

const HEAD = 1;
const BASE = 2;
const BOTH = HEAD | BASE;

/**
 * `git rev-list --left-right --count base...head`: both tips are walked newest
 * first, each commit painted with the sides that reach it, until every commit
 * left to visit is reachable from both (git's paint-down-to-common). Bounded
 * by `limit` commits read; memoized by the two commit ids.
 */
export async function countAheadBehind(
	repo: Repo,
	baseOid: string,
	headOid: string,
	options: { limit: number; hooks?: OpsHooks },
): Promise<AheadBehind> {
	if (baseOid === headOid) return { ahead: 0, behind: 0, complete: true };
	const cacheKey = `ahead-behind:${repo.gitdir}:${baseOid}:${headOid}:${options.limit}`;
	const cached = options.hooks?.resultCache?.get<AheadBehind>(cacheKey);
	if (cached) return cached;

	const flags = new Map<string, number>([
		[headOid, HEAD],
		[baseOid, BASE],
	]);
	const times = new Map<string, number>();
	const parents = new Map<string, string[]>();
	const load = async (oid: string) => {
		if (times.has(oid)) return;
		const { commit } = await getCommit(repo, oid);
		times.set(oid, commit.committer.timestamp);
		parents.set(oid, commit.parent);
	};
	await Promise.all([load(headOid), load(baseOid)]);
	const queue = [headOid, baseOid];
	let read = 2;
	let complete = true;
	while (queue.some((oid) => flags.get(oid) !== BOTH)) {
		if (read >= options.limit) {
			complete = false;
			break;
		}
		queue.sort((a, b) => (times.get(a) ?? 0) - (times.get(b) ?? 0));
		const oid = queue.pop() as string;
		const paint = flags.get(oid) ?? 0;
		const next = (parents.get(oid) ?? []).filter(
			(parent) => ((flags.get(parent) ?? 0) | paint) !== flags.get(parent),
		);
		const unread = next.filter((parent) => !times.has(parent));
		read += unread.length;
		await Promise.all(unread.map(load));
		for (const parent of next) {
			const had = flags.get(parent);
			flags.set(parent, (had ?? 0) | paint);
			if (had === undefined) queue.push(parent);
			else if (!queue.includes(parent)) queue.push(parent);
		}
	}
	let ahead = 0;
	let behind = 0;
	for (const paint of flags.values()) {
		if (paint === HEAD) ahead++;
		else if (paint === BASE) behind++;
	}
	const result = { ahead, behind, complete };
	if (complete) options.hooks?.resultCache?.set(cacheKey, result);
	return result;
}
