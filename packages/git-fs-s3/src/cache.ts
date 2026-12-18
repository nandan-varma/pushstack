import { LRUCache } from "lru-cache";
import type {
	ListOptions,
	ListResult,
	ObjectStat,
	ObjectStore,
} from "./types.js";

export interface CacheOptions {
	/** Maximum bytes of object data held in memory. Default 50 MiB. */
	maxBytes?: number;
	/**
	 * Largest single entry admitted to the cache. Defaults to a tenth of
	 * `maxBytes` so one huge packfile cannot evict the whole working set.
	 */
	maxEntryBytes?: number;
	/**
	 * Largest range read (`getRange`) admitted to the cache, in bytes. A range
	 * read is a slice of a pack at a known offset: a header probe, or a small
	 * object's bytes. Slices up to this size are cached; larger slices always
	 * go to the backing store so a big blob cannot churn the cache. Range
	 * entries have their own LRU, capped at a quarter of `maxBytes`. Default
	 * 64 KiB; 0 disables range caching.
	 */
	maxRangeBytes?: number;
	/** Entry time-to-live in milliseconds. Default 60 000. */
	ttlMs?: number;
	/**
	 * Override the TTL for a specific key (get/head) or list prefix (list),
	 * in milliseconds. Return `undefined` to fall back to `ttlMs`. Git refs
	 * (`refs/heads/<branch>`, `HEAD`) are mutable — the same key's value
	 * changes on every push — unlike content-addressed object keys, which
	 * never change for a given key and are safe to cache for the full
	 * `ttlMs`. Without this, a long `ttlMs` tuned for objects also caches
	 * ref reads that long, so a warm process can keep serving a
	 * pre-push ref value for the rest of that TTL even though nothing
	 * changed *this* process's own cache (see `invalidate`) — it just never
	 * knew to. Give ref-like keys a short override (a few seconds) instead:
	 * a ref read is one small object, so re-reading it far more often than
	 * `ttlMs` is cheap, and every read downstream of a fresh ref (tree,
	 * commit, blob — all keyed by the sha it resolves to) still gets the
	 * full-length cache/coalescing benefit.
	 */
	ttlForKey?: (key: string) => number | undefined;
	/**
	 * Also cache "key does not exist" results. Loose-object probes on packed
	 * repositories are almost always misses, so this saves many round trips —
	 * but only enable it when a single process is the only writer, otherwise
	 * another instance's push can be masked for up to `ttlMs`.
	 */
	cacheMisses?: boolean;
	/**
	 * Also cache `list()` results (directory listings and `limit: 1`
	 * existence probes). Writes through this store keep cached listings
	 * consistent; after writing to the backend by any other means, call
	 * `invalidate()` with the affected prefix. Default false.
	 */
	cacheLists?: boolean;
	/**
	 * Collapse concurrent `get`/`head`/`list` calls for the same key into a
	 * single backend request. Default true.
	 */
	coalesce?: boolean;
	/**
	 * The scope reads are coalesced within: only calls that get the same
	 * object back share an in-flight read, and `undefined` coalesces nothing.
	 * Default: one scope for the whole process. On Cloudflare Workers return
	 * the current request's scope, since a request must never await another
	 * request's I/O (it fails, or hangs if that request is cancelled).
	 */
	coalesceScope?: () => object | undefined;
	/**
	 * Return defensive copies from `get` (and copy on admit), so a caller
	 * mutating returned bytes can't corrupt the cache. Default true. Set
	 * false when no reader mutates results (isomorphic-git doesn't): every
	 * hit otherwise copies the whole entry, which for packfiles is megabytes
	 * per read.
	 */
	copy?: boolean;
	/** Called when a read is answered from cache. */
	onHit?: (key: string) => void;
	/** Called when a read has to go to the backing store. */
	onMiss?: (key: string) => void;
}

/** An {@link ObjectStore} wrapper that also supports explicit invalidation. */
export interface CachedObjectStore extends ObjectStore {
	/**
	 * Drop every cached entry — contents, misses, and listings — whose key
	 * falls under `prefix` (exact keys included). Call this after the backing
	 * store was modified by something other than this wrapper.
	 */
	invalidate(prefix: string): void;
}

/** In-flight backend reads one coalescing scope may join. */
interface PendingReads {
	gets: Map<string, Promise<Uint8Array | null>>;
	heads: Map<string, Promise<ObjectStat | null>>;
	lists: Map<string, Promise<ListResult>>;
	ranges: Map<string, Promise<Uint8Array | null>>;
}

const MISS = Symbol("miss");
type CacheEntry = Uint8Array | typeof MISS;

interface ListEntry {
	result: ListResult;
	prefix: string;
	probe: boolean;
	empty: boolean;
}

function listEntrySize(entry: ListEntry): number {
	let size = entry.prefix.length + 16;
	for (const o of entry.result.objects) size += o.key.length + 8;
	for (const p of entry.result.prefixes) size += p.length;
	return size;
}

function copyListResult(result: ListResult): ListResult {
	return {
		objects: result.objects.map((o) => ({ ...o })),
		prefixes: [...result.prefixes],
	};
}

/**
 * Wrap an {@link ObjectStore} with an in-process LRU read cache.
 *
 * Git object keys are content-addressed and therefore immutable, which makes
 * them ideal cache entries; mutable keys (refs, packed-refs) are bounded by
 * `ttlMs`. Writes and deletes through this wrapper invalidate their key and
 * any cached listings they affect — with one asymmetry: a non-empty `limit: 1`
 * probe (a "directory exists" answer) survives writes underneath it, because
 * adding a key below a prefix cannot make that prefix stop existing, while
 * empty probes and full listings are always dropped.
 */
export function createCachedStore(
	store: ObjectStore,
	options: CacheOptions = {},
): CachedObjectStore {
	const maxBytes = options.maxBytes ?? 50 * 1024 * 1024;
	const maxEntryBytes = options.maxEntryBytes ?? Math.ceil(maxBytes / 10);
	const ttl = options.ttlMs ?? 60_000;
	const ttlForKey = options.ttlForKey;
	const cacheMisses = options.cacheMisses ?? false;
	const cacheLists = options.cacheLists ?? false;
	const range = store.getRange?.bind(store);
	const getStream = store.getStream?.bind(store);
	const putStream = store.putStream?.bind(store);
	const copyObject = store.copy?.bind(store);
	const maxRangeBytes = options.maxRangeBytes ?? 64 * 1024;
	const coalesce = options.coalesce ?? true;
	const copy = options.copy ?? true;
	const clone = (data: Uint8Array) => (copy ? data.slice() : data);
	const onHit = options.onHit;
	const onMiss = options.onMiss;

	const cache = new LRUCache<string, CacheEntry>({
		maxSize: maxBytes,
		sizeCalculation: (value) => (value === MISS ? 1 : value.byteLength || 1),
		ttl,
	});
	const listCache = new LRUCache<string, ListEntry>({
		maxSize: Math.max(1, Math.ceil(maxBytes / 10)),
		sizeCalculation: listEntrySize,
		ttl,
	});

	// Range slices, keyed `${key}\0${start}\0${end}`. Separate from `cache`
	// because a slice is not the whole object: `get`/`head` must never see it.
	// `rangeKeysByObject` indexes them by object key so a write to one object
	// drops only that object's slices; `dispose` keeps it in step with LRU
	// eviction and TTL expiry.
	const rangeKeysByObject = new Map<string, Set<string>>();
	const rangeCache = new LRUCache<string, Uint8Array>({
		maxSize: Math.max(1, Math.ceil(maxBytes / 4)),
		sizeCalculation: (value) => value.byteLength || 1,
		ttl,
		dispose: (_value, rangeKey) => {
			const key = rangeKey.slice(0, rangeKey.indexOf("\0"));
			const keys = rangeKeysByObject.get(key);
			if (keys?.delete(rangeKey) && keys.size === 0) {
				rangeKeysByObject.delete(key);
			}
		},
	});
	const rangePrefix = (key: string) => `${key}\0`;
	const admitRange = (key: string, rangeKey: string, data: Uint8Array) => {
		rangeCache.set(rangeKey, clone(data), { ttl: ttlForKey?.(key) });
		// lru-cache silently rejects an entry larger than maxSize, without
		// calling `dispose`; indexing it would leak.
		if (!rangeCache.has(rangeKey)) return;
		const keys = rangeKeysByObject.get(key) ?? new Set<string>();
		keys.add(rangeKey);
		rangeKeysByObject.set(key, keys);
	};
	const processScope = {};
	const scopeOf = options.coalesceScope ?? (() => processScope);
	const pendingByScope = new WeakMap<object, PendingReads>();
	const pending = (): PendingReads | undefined => {
		const scope = coalesce ? scopeOf() : undefined;
		if (scope === undefined) return undefined;
		let reads = pendingByScope.get(scope);
		if (!reads) {
			reads = {
				gets: new Map(),
				heads: new Map(),
				lists: new Map(),
				ranges: new Map(),
			};
			pendingByScope.set(scope, reads);
		}
		return reads;
	};
	const pendingRangeObjects = () =>
		[...(pending()?.ranges.keys() ?? [])].map((k) =>
			k.slice(0, k.indexOf("\0")),
		);
	const dropRanges = (key: string) => {
		for (const rangeKey of [...(rangeKeysByObject.get(key) ?? [])]) {
			rangeCache.delete(rangeKey);
		}
		const prefix = rangePrefix(key);
		const ranges = pending()?.ranges;
		for (const rangeKey of [...(ranges?.keys() ?? [])]) {
			if (rangeKey.startsWith(prefix)) ranges?.delete(rangeKey);
		}
	};

	/**
	 * Bumped by every write, delete and invalidation. A backend read that
	 * started before one of those may finish after it carrying the old answer
	 * (the old bytes, or "missing" for a key that now exists); it still
	 * answers its own callers, but only a read that saw no write in between
	 * may populate the cache — otherwise a stale miss could hide a freshly
	 * written object for the whole TTL.
	 */
	let generation = 0;
	const unchangedSince = (start: number) => generation === start;

	const admit = (key: string, data: Uint8Array) => {
		if (data.byteLength <= maxEntryBytes) {
			cache.set(key, clone(data), { ttl: ttlForKey?.(key) });
		}
	};

	function clearStaleListEntries(key: string): void {
		for (const [listKey, entry] of listCache.entries()) {
			if (!key.startsWith(entry.prefix)) continue;
			if (entry.probe && !entry.empty) continue;
			listCache.delete(listKey);
		}
		// Readers arriving after this write must not join a listing that
		// started before it.
		const lists = pending()?.lists;
		for (const listKey of [...(lists?.keys() ?? [])]) {
			const prefix = listKey.split("|").slice(2).join("|");
			if (key.startsWith(prefix)) lists?.delete(listKey);
		}
	}

	/** A write to `key` happened: no in-flight read of it may be joined or cached. */
	function noteWrite(key: string): void {
		generation++;
		const reads = pending();
		reads?.gets.delete(key);
		reads?.heads.delete(key);
		dropRanges(key);
	}

	async function write<T>(
		key: string,
		operation: () => Promise<T>,
		data?: Uint8Array,
	): Promise<T> {
		let result: T;
		noteWrite(key);
		try {
			result = await operation();
		} finally {
			// Even a failed write may have landed.
			noteWrite(key);
			cache.delete(key);
			clearStaleListEntries(key);
		}
		if (data) admit(key, data);
		return result;
	}

	function coalesced<K extends keyof PendingReads, T>(
		kind: K,
		key: string,
		fn: () => Promise<T>,
	): Promise<T> {
		const reads = pending()?.[kind] as Map<string, Promise<T>> | undefined;
		if (!reads) return fn();
		const inflight = reads.get(key);
		if (inflight !== undefined) return inflight;
		const p = fn().finally(() => {
			if (reads.get(key) === p) reads.delete(key);
		});
		reads.set(key, p);
		return p;
	}

	return {
		async get(key: string): Promise<Uint8Array | null> {
			const cached = cache.get(key);
			if (cached !== undefined) {
				onHit?.(key);
				return cached === MISS ? null : clone(cached);
			}
			const data = await coalesced("gets", key, async () => {
				onMiss?.(key);
				const start = generation;
				const fetched = await store.get(key);
				if (unchangedSince(start)) {
					if (fetched !== null) {
						admit(key, fetched);
					} else if (cacheMisses) {
						cache.set(key, MISS, { ttl: ttlForKey?.(key) });
					}
				}
				return fetched;
			});
			return data === null ? null : clone(data);
		},

		put: (key, data) => write(key, () => store.put(key, data), data),

		...(getStream ? { getStream } : {}),
		...(putStream
			? {
					putStream: (key: string, body: ReadableStream<Uint8Array>) =>
						write(key, () => putStream(key, body)),
				}
			: {}),
		...(copyObject
			? {
					copy: (from: string, to: string) =>
						write(to, () => copyObject(from, to)),
				}
			: {}),

		async delete(key: string): Promise<void> {
			noteWrite(key);
			try {
				await store.delete(key);
			} finally {
				noteWrite(key);
				cache.delete(key);
				clearStaleListEntries(key);
			}
			if (cacheMisses) {
				cache.set(key, MISS, { ttl: ttlForKey?.(key) });
			} else {
				cache.delete(key);
			}
		},

		async head(key: string): Promise<ObjectStat | null> {
			const cached = cache.get(key);
			if (cached !== undefined) {
				onHit?.(key);
				return cached === MISS ? null : { size: cached.byteLength };
			}
			return coalesced("heads", key, async () => {
				onMiss?.(key);
				const start = generation;
				const stat = await store.head(key);
				if (stat === null && cacheMisses && unchangedSince(start)) {
					cache.set(key, MISS, { ttl: ttlForKey?.(key) });
				}
				return stat;
			});
		},

		async list(prefix: string, listOptions?: ListOptions): Promise<ListResult> {
			if (!cacheLists) return store.list(prefix, listOptions);
			const listKey = `${listOptions?.delimiter ?? ""}|${listOptions?.limit ?? ""}|${prefix}`;
			const cached = listCache.get(listKey);
			if (cached !== undefined) {
				onHit?.(prefix);
				return copyListResult(cached.result);
			}
			const result = await coalesced("lists", listKey, async () => {
				onMiss?.(prefix);
				const start = generation;
				const fetched = await store.list(prefix, listOptions);
				if (!unchangedSince(start)) return fetched;
				listCache.set(
					listKey,
					{
						result: copyListResult(fetched),
						prefix,
						probe: listOptions?.limit === 1,
						empty:
							fetched.objects.length === 0 && fetched.prefixes.length === 0,
					},
					{ ttl: ttlForKey?.(prefix) },
				);
				return fetched;
			});
			return copyListResult(result);
		},

		// Small slices are cached (see `maxRangeBytes`); larger ones go straight
		// to the backing store.
		...(range
			? {
					async getRange(
						key: string,
						start: number,
						end: number,
					): Promise<Uint8Array | null> {
						// The whole object is already here (a prefetched pack):
						// slice it rather than asking the backend again.
						const whole = cache.get(key);
						if (whole instanceof Uint8Array) {
							onHit?.(key);
							const slice = whole.subarray(start, end + 1);
							return copy ? slice.slice() : slice;
						}
						if (end - start + 1 > maxRangeBytes) return range(key, start, end);
						const rangeKey = `${rangePrefix(key)}${start}\0${end}`;
						const cached = rangeCache.get(rangeKey);
						if (cached !== undefined) {
							onHit?.(key);
							return clone(cached);
						}
						const data = await coalesced("ranges", rangeKey, async () => {
							onMiss?.(key);
							const gen = generation;
							const fetched = await range(key, start, end);
							if (fetched !== null && unchangedSince(gen)) {
								admitRange(key, rangeKey, fetched);
							}
							return fetched;
						});
						return data === null ? null : clone(data);
					},
				}
			: {}),

		invalidate(prefix: string): void {
			generation++;
			for (const key of [
				...rangeKeysByObject.keys(),
				...pendingRangeObjects(),
			]) {
				if (key.startsWith(prefix)) dropRanges(key);
			}
			const reads = pending();
			for (const map of [reads?.gets, reads?.heads]) {
				for (const key of [...(map?.keys() ?? [])]) {
					if (key.startsWith(prefix)) map?.delete(key);
				}
			}
			reads?.lists.clear();
			for (const key of cache.keys()) {
				if (key.startsWith(prefix)) cache.delete(key);
			}
			for (const [listKey, entry] of listCache.entries()) {
				if (
					entry.prefix.startsWith(prefix) ||
					prefix.startsWith(entry.prefix)
				) {
					listCache.delete(listKey);
				}
			}
		},
	};
}
