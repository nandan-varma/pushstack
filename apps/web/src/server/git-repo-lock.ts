/**
 * Web writes and lifecycle operations take a wildcard publish lease ("*") in
 * RepoStore. It excludes other wildcard leases and receive-pack publish leases
 * for either the repository or its wiki. Leases have a fixed expiry; the
 * Durable Object's alarm clears expired holders.
 */

import {
	gistStoreStub,
	type RepoStoreStub,
	repoStoreStub,
} from "./git-ref-store";
import { logError } from "./perf-log";
import { forgetRequestRepos } from "./request-repos";

// Just over the DO lease, so a waiter always outlasts a lease minted right
// before it started waiting.
const LOCK_ACQUIRE_TIMEOUT_MS = 65_000;
const LOCK_POLL_BASE_MS = 20;

function repositoryOfLockKey(lockKey: string) {
	const slash = lockKey.indexOf("/");
	if (slash <= 0 || slash === lockKey.length - 1) {
		throw new Error(`Unknown repository lock key: ${lockKey}`);
	}
	return {
		ownerKey: lockKey.slice(0, slash),
		repoName: lockKey.slice(slash + 1),
	};
}

function stubForLockKey(lockKey: string): RepoStoreStub {
	if (lockKey.startsWith("gists/")) {
		return gistStoreStub(lockKey.slice("gists/".length));
	}
	const { ownerKey, repoName } = repositoryOfLockKey(lockKey);
	return repoStoreStub(ownerKey, repoName);
}

async function acquireLock(stub: RepoStoreStub): Promise<string> {
	const deadline = Date.now() + LOCK_ACQUIRE_TIMEOUT_MS;
	for (;;) {
		try {
			return (await stub.beginPublish("*")).token;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (!/already in progress/.test(message)) throw error;
			if (Date.now() >= deadline) {
				throw new Error(
					"Timed out waiting for the lock (held by another writer)",
				);
			}
			await new Promise((resolve) =>
				setTimeout(resolve, LOCK_POLL_BASE_MS * (1 + Math.random())),
			);
		}
	}
}

/**
 * Run fn holding the repo-wide wildcard lock on the Durable Object named by
 * lockKey: ownerKey/repoName for a repository/wiki, gists/<id> for a gist.
 */
export async function withLockKey<T>(
	lockKey: string,
	fn: () => Promise<T>,
): Promise<T> {
	const stub = stubForLockKey(lockKey);
	const token = await acquireLock(stub);
	// Refs and packs read before the lock may already be stale: the work under
	// it starts from a new handle.
	if (!lockKey.startsWith("gists/")) {
		const { ownerKey, repoName } = repositoryOfLockKey(lockKey);
		forgetRequestRepos(ownerKey, repoName);
	}
	try {
		return await fn();
	} finally {
		await stub
			.abortPublish("*", token)
			.catch((err: unknown) =>
				logError("git-repo-lock", `Failed to release lock ${lockKey}`, err),
			);
	}
}

/** The git write lock for one repository. */
export function withRepositoryLock<T>(
	ownerKey: string,
	repoName: string,
	fn: () => Promise<T>,
): Promise<T> {
	return withLockKey(`${ownerKey}/${repoName}`, fn);
}

/**
 * The git write lock for one gist: its key is the gist's storage prefix, and
 * "gists" is a reserved username so no repository can share it.
 */
export function withGistLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
	return withLockKey(`gists/${id}`, fn);
}

/**
 * Several gists' locks at once, taken in one global order as
 * {@link withRepositoryLocks} does; a gist named twice is locked once.
 */
export function withGistLocks<T>(
	ids: readonly string[],
	fn: () => Promise<T>,
): Promise<T> {
	const ordered = [...new Set(ids.map((id) => `gists/${id}`))].sort();
	const run = (index: number): Promise<T> =>
		index === ordered.length
			? fn()
			: withLockKey(ordered[index] as string, () => run(index + 1));
	return run(0);
}

/**
 * Several repositories' locks at once, taken in one global order (by
 * ownerKey/repoName), each distinct repository once. Two callers that need the
 * same pair in opposite roles would otherwise hold one lock each and wait for
 * the other until the acquire timeout. A repository named twice (a repository
 * forked into its own name) is locked once, since the lock is not reentrant.
 */
export function withRepositoryLocks<T>(
	repos: ReadonlyArray<{ ownerKey: string; repoName: string }>,
	fn: () => Promise<T>,
): Promise<T> {
	const ordered = [
		...new Set(repos.map((repo) => `${repo.ownerKey}/${repo.repoName}`)),
	].sort();
	const run = (index: number): Promise<T> =>
		index === ordered.length
			? fn()
			: withLockKey(ordered[index] as string, () => run(index + 1));
	return run(0);
}
