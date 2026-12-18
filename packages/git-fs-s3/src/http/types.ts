import type { Repo } from "../ops/types.js";
import type { GitFsClient } from "../types.js";

/**
 * Transport-agnostic HTTP response the handlers produce.
 *
 * `body` is pinned to `Uint8Array<ArrayBuffer>` (not the bare `Uint8Array`,
 * whose default type argument isn't consistent across TypeScript versions)
 * so it's always assignable to Fetch API `BodyInit` regardless of which
 * TypeScript/lib version a consumer compiles against — every producer here
 * (`concat`, `pktLine`, `TextEncoder.encode`) is ArrayBuffer-backed already.
 * A pack is the one body that is a stream: it is never held whole.
 */
export interface GitHttpResult<Body = Uint8Array<ArrayBuffer>> {
	status: number;
	headers: Record<string, string>;
	body: Body;
}

/** The response of a handler whose body can be a pack stream (`handleUploadPack`). */
export type StreamedGitHttpResult = GitHttpResult<
	Uint8Array<ArrayBuffer> | ReadableStream<Uint8Array<ArrayBuffer>>
>;

/** Optional instrumentation hooks shared by the /http handlers. */
export interface HttpHooks {
	/** Wrap a timed sub-step. Default: run directly. */
	step?: <T>(label: string, fn: () => Promise<T>) => Promise<T>;
	/** Non-fatal problem sink (missing objects, failed repacks). */
	onWarn?: (message: string, error?: unknown) => void;
}

export const runStep = <T>(
	hooks: HttpHooks | undefined,
	label: string,
	fn: () => Promise<T>,
): Promise<T> => (hooks?.step ? hooks.step(label, fn) : fn());

/**
 * The raw promise-fs surface some /http paths need beyond isomorphic-git's
 * plumbing (writing an incoming pack file, listing/deleting pack files).
 * Both `node:fs` and this package's `GitFs` satisfy it via `.promises`.
 */
export interface RawFsPromisesLike
	extends Pick<
		GitFsClient["promises"],
		"getRange" | "getStream" | "putStream" | "copy"
	> {
	readFile(path: string): Promise<Uint8Array | string>;
	writeFile(path: string, data: Uint8Array | string): Promise<void>;
	unlink(path: string): Promise<void>;
	readdir(path: string): Promise<string[]>;
	mkdir(path: string, options?: { recursive?: boolean }): Promise<unknown>;
	stat(path: string): Promise<unknown>;
}

export type RawFsPromises = RawFsPromisesLike;

export function rawFs(repo: Repo): RawFsPromises {
	if (repo.raw) return repo.raw;
	const fs = repo.fs as { promises?: RawFsPromises };
	if (!fs?.promises) {
		throw new TypeError(
			"This operation needs a promise fs (`fs.promises`) — node:fs and createGitFs both provide one",
		);
	}
	return fs.promises;
}
