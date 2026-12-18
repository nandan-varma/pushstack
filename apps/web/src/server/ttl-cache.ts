import { LRUCache } from "lru-cache";
import { requestScope } from "./perf-log";

/**
 * In-process TTL cache for short-lived database reads (repository rows,
 * access decisions) repeated within one page load. Concurrent misses for a key
 * share one fetch only within the current request: a Worker request must never
 * await another request's I/O. Bounded: past `maxEntries`, the least recently
 * used entry goes first.
 */
export interface TtlCoalescedCache<V> {
	get(key: string, fetch: () => Promise<V>): Promise<V>;
	/** The cached value, or undefined when absent or expired; never fetches. */
	peek(key: string): V | undefined;
	set(key: string, value: V): void;
	/** Forget `key`; a fetch still in flight is not cached. */
	delete(key: string): void;
	/**
	 * Forget every entry whose key starts with `prefix` — for a mutation that
	 * invalidates a whole key space at once (every user's access decision for one
	 * repository, say) rather than one key.
	 */
	deletePrefix(prefix: string): void;
}

export function createTtlCoalescedCache<V>(options: {
	ttlMs: number;
	maxEntries?: number;
	onHit?: (key: string) => void;
	onMiss?: (key: string) => void;
	onCoalesce?: (key: string) => void;
}): TtlCoalescedCache<V> {
	const { onHit, onMiss, onCoalesce } = options;
	// LRUCache refuses to store `undefined`, so a wrapper keeps null/false values.
	const cache = new LRUCache<string, { value: V }>({
		max: options.maxEntries ?? 10_000,
		ttl: options.ttlMs,
	});
	const inFlight = new WeakMap<object, Map<string, Promise<V>>>();
	// Bumped by every delete: a fetch that started before one may not cache.
	let epoch = 0;

	function pendingFor(scope: object | undefined) {
		if (!scope) return undefined;
		let pending = inFlight.get(scope);
		if (!pending) {
			pending = new Map();
			inFlight.set(scope, pending);
		}
		return pending;
	}

	function forget(matches: (key: string) => boolean) {
		epoch++;
		for (const key of [...cache.keys()]) if (matches(key)) cache.delete(key);
		const pending = pendingFor(requestScope());
		for (const key of [...(pending?.keys() ?? [])]) {
			if (matches(key)) pending?.delete(key);
		}
	}

	return {
		peek: (key) => cache.peek(key)?.value,
		get(key, compute) {
			const cached = cache.get(key);
			if (cached) {
				onHit?.(key);
				return Promise.resolve(cached.value);
			}
			const pending = pendingFor(requestScope());
			const running = pending?.get(key);
			if (running) {
				onCoalesce?.(key);
				return running;
			}
			onMiss?.(key);
			const start = epoch;
			const promise = compute()
				.then((value) => {
					if (epoch === start) cache.set(key, { value });
					return value;
				})
				.finally(() => {
					if (pending?.get(key) === promise) pending.delete(key);
				});
			pending?.set(key, promise);
			return promise;
		},
		set(key, value) {
			cache.set(key, { value });
		},
		delete(key) {
			forget((candidate) => candidate === key);
		},
		deletePrefix(prefix) {
			forget((candidate) => candidate.startsWith(prefix));
		},
	};
}
