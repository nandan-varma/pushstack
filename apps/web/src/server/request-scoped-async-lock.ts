import { requestScope } from "./perf-log";

type Callback<T> = () => T | Promise<T>;

/**
 * The Worker build's stand-in for the `async-lock` package, which
 * isomorphic-git keeps as one process-wide lock for refs, the index and loose
 * object writes. On Workers, a request queued behind another request's lock
 * awaits a promise the other request resolves (and may already have been
 * canceled as hung), so each request gets its own lock queue. Outside a
 * request no queue is shared either: there is no caller to serialize against.
 */
export default class RequestScopedAsyncLock {
	private readonly queues = new WeakMap<object, Map<string, Promise<void>>>();

	constructor(_options?: unknown) {}

	acquire<T>(key: string | readonly string[], callback: Callback<T>) {
		// Deduplicated: a repeated key would wait on its own gate forever.
		const keys = [
			...new Set(Array.isArray(key) ? key : [key as string]),
		].sort();
		return this.withKeys(keys, 0, callback);
	}

	private async withKeys<T>(
		keys: readonly string[],
		index: number,
		callback: Callback<T>,
	): Promise<T> {
		if (index === keys.length) return callback();
		const map = this.queueFor();
		const key = keys[index] as string;
		const previous = map.get(key) ?? Promise.resolve();
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const tail = previous.then(() => gate);
		map.set(key, tail);
		await previous;
		try {
			return await this.withKeys(keys, index + 1, callback);
		} finally {
			release();
			if (map.get(key) === tail) map.delete(key);
		}
	}

	private queueFor(): Map<string, Promise<void>> {
		const scope = requestScope();
		if (!scope) return new Map();
		let map = this.queues.get(scope);
		if (!map) {
			map = new Map();
			this.queues.set(scope, map);
		}
		return map;
	}
}
