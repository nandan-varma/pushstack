/**
 * An object's size without reading (or inflating) the object.
 *
 * Why this exists: a git object's length lives in its pack entry, but the only
 * way isomorphic-git will hand you an object's bytes is by inflating the whole
 * thing — so "is this blob too large to render or diff" could only be asked
 * *after* loading it, which is exactly the cost a size limit is meant to avoid.
 * A 500 MB blob committed to a public repository would be materialised in
 * memory by a single page view before any limit could reject it.
 *
 * Reading the answer is cheap but not trivial, because git stores an object two
 * ways:
 *
 * - **whole** — the entry header records the size, so a small range read at the
 *   entry's offset answers it;
 * - **as a delta** — the entry header records the size of the *delta stream*,
 *   and the reconstructed size is the second varint inside the delta data, which
 *   is itself deflated. Only a bounded prefix of that stream is needed, so
 *   {@link inflateHead} recovers it without inflating the object.
 *
 * Either way the answer is exact, which matters because it decides whether a
 * caller may load the object at all. The cost is one `.idx` read (served from
 * the fs cache after the first) plus one or two small range reads of the pack,
 * so a caller can ask about a hundred objects without fetching a pack.
 *
 * `null` means "not a packed object whose size could be read" — a loose object,
 * a genuinely absent one, an unreadable index, a store without range reads, or
 * a delta prefix too short to yield its header. A caller must then read the
 * object rather than treating `null` as "too large"; see the call sites.
 */
import pako from "pako";
import { concat, toHex } from "./edge-utils.js";
import { rawFs } from "./http/types.js";
import type { Repo } from "./ops/types.js";
import {
	OBJ_OFS_DELTA,
	OBJ_REF_DELTA,
	OID_BYTES,
	readDeltaHeader,
	readEntryHeader,
	readOfsDeltaOffset,
} from "./pack-entry.js";
import { packFileName, parsePackDirectory } from "./pack-files.js";
import { findPackIndexOffset } from "./pack-index.js";

/**
 * Bytes fetched at an entry's offset. The entry header itself is at most 10
 * bytes for a 64-bit length, a `REF_DELTA`'s base id is 20, and an `OFS_DELTA`'s
 * base offset at most 10 — 40 bytes, so 64 answers the layout without a second
 * request.
 */
const ENTRY_PROBE_BYTES = 64;

/**
 * Compressed bytes fetched from a delta's data. A delta header is two varints
 * (at most 10 bytes each) whose compressed form is smaller still, so this is
 * generous by orders of magnitude while staying a bounded read.
 */
const DELTA_PROBE_BYTES = 4 * 1024;

/**
 * Bytes from the store. `ArrayBuffer.isView`, not `instanceof Uint8Array`: a
 * store may hand back a Uint8Array (or Buffer) from another realm, which
 * `instanceof` rejects — silently making every packed object "unknown".
 */
function isBytes(value: unknown): value is Uint8Array {
	return ArrayBuffer.isView(value) && !(value instanceof DataView);
}

/**
 * No pack directory yet means no packs; any other listing failure throws, so
 * a storage outage is never mistaken for "no packed objects".
 */
function noPackDirectory(error: unknown): string[] {
	if ((error as { code?: string } | null)?.code === "ENOENT") return [];
	throw error;
}

async function locatePackedObject(
	repo: Repo,
	oid: string,
): Promise<{ packName: string; offset: number } | null> {
	const fsp = rawFs(repo);
	const packDir = `${repo.gitdir}/objects/pack`;
	const indexes = parsePackDirectory(
		await fsp.readdir(packDir).catch(noPackDirectory),
	).filter((file) => file.kind === "idx");

	for (const { base } of indexes) {
		const idx = await fsp.readFile(`${packDir}/${packFileName(base, "idx")}`);
		if (!isBytes(idx)) continue;
		const offset = findPackIndexOffset(idx, oid);
		if (offset !== null) {
			return { packName: packFileName(base, "pack"), offset };
		}
	}
	return null;
}

/** Compressed bytes of a loose object read for its `<type> <size>` header. */
const LOOSE_HEAD_PROBE_BYTES = 1024;

/**
 * The leading bytes a zlib stream's opening `compressed` bytes inflate to, or
 * null when they yield none. Not `DecompressionStream`: on Workers a truncated
 * input errors the stream before any output reaches the reader, so every probe
 * came back empty there. pako's sync flush hands over whatever the prefix
 * yields, and ignores bytes after the stream's end.
 */
function inflateHead(compressed: Uint8Array): Uint8Array | null {
	const inflator = new pako.Inflate({ windowBits: 15, chunkSize: 16 * 1024 });
	const chunks: Uint8Array[] = [];
	inflator.onData = (chunk) => {
		chunks.push(chunk);
	};
	inflator.push(compressed, 2);
	return chunks.length === 0 ? null : concat(...chunks);
}

function rangeReader(repo: Repo) {
	const promises = rawFs(repo) as {
		getRange?: (
			key: string,
			start: number,
			end: number,
		) => Promise<Uint8Array | null>;
	};
	if (!promises.getRange) return null;
	return (key: string, start: number, end: number) => {
		if (!promises.getRange) return Promise.resolve(null);
		return promises.getRange(key, start, end);
	};
}

/**
 * A delta entry's reconstructed size, read from the header its deflated data
 * opens with. `null` when the bounded prefix doesn't yield a complete header.
 */
async function deltaResultSize(
	read: NonNullable<ReturnType<typeof rangeReader>>,
	packKey: string,
	dataStart: number,
): Promise<number | null> {
	const compressed = await read(
		packKey,
		dataStart,
		dataStart + DELTA_PROBE_BYTES - 1,
	);
	if (!compressed || compressed.byteLength === 0) return null;

	const inflated = inflateHead(compressed);
	if (!inflated) return null;

	const header = readDeltaHeader(inflated, 0);
	return header.length <= inflated.byteLength ? header.resultSize : null;
}

/**
 * `oid`'s size in bytes, or `null` when it isn't a packed object this can read
 * (see the module comment for what that means to a caller).
 */
export async function getObjectSize(
	repo: Repo,
	oid: string,
): Promise<number | null> {
	// Without range reads the pack would have to be fetched whole, which is the
	// cost this exists to avoid — so report "unknown" and let the caller read.
	const read = rangeReader(repo);
	if (!read) return null;

	const located = await locatePackedObject(repo, oid);
	if (!located) return null;

	const packKey = `${repo.gitdir}/objects/pack/${located.packName}`;
	const probe = await read(
		packKey,
		located.offset,
		located.offset + ENTRY_PROBE_BYTES - 1,
	);
	if (!probe || probe.byteLength === 0) return null;

	const header = readEntryHeader(probe, 0);
	// A header that ran off the end of the probe is a header this read, not one
	// it can interpret.
	if (header.length > probe.byteLength) return null;
	if (header.type !== OBJ_OFS_DELTA && header.type !== OBJ_REF_DELTA) {
		return header.size;
	}

	// The base reference sits between the entry header and the deflated delta
	// data: 20 bytes of oid for `REF_DELTA`, or a backwards offset for
	// `OFS_DELTA`.
	const bodyStart = located.offset + header.length;
	let dataStart: number;
	if (header.type === OBJ_REF_DELTA) {
		dataStart = bodyStart + OID_BYTES;
	} else {
		const base = readOfsDeltaOffset(probe, header.length);
		if (header.length + base.length > probe.byteLength) return null;
		dataStart = bodyStart + base.length;
	}
	return deltaResultSize(read, packKey, dataStart);
}

/** Range reads one batch keeps in flight at once. */
export const BATCH_MAX_IN_FLIGHT = 8;

async function runPooled(
	tasks: Array<() => Promise<void>>,
	limit: number,
): Promise<void> {
	let next = 0;
	const worker = async () => {
		while (next < tasks.length) {
			const task = tasks[next++];
			if (task) await task();
		}
	};
	await Promise.all(
		Array.from({ length: Math.min(limit, tasks.length) }, worker),
	);
}

/** The most one batched read fetches. */
const BATCH_MAX_SPAN_BYTES = 1024 * 1024;
/**
 * The most a window may average per entry. On R2 a request's latency, not its
 * bytes, is the cost, so entries scattered through a pack still share reads;
 * the average keeps two lone probes far apart from becoming one large read.
 */
const BATCH_MAX_BYTES_PER_ENTRY = 64 * 1024;
/** Pack bytes fetched at a time while probing headers; also the cache unit. */
const TYPE_BLOCK_BYTES = 1024 * 1024;
/** Blocks one {@link getObjectTypes} call keeps for delta bases near its objects. */
const TYPE_WINDOW_CACHE_BYTES = 16 * 1024 * 1024;

async function packIndexes(
	repo: Repo,
): Promise<Array<{ packName: string; idx: Uint8Array }>> {
	const fsp = rawFs(repo);
	const packDir = `${repo.gitdir}/objects/pack`;
	const files = parsePackDirectory(
		await fsp.readdir(packDir).catch(noPackDirectory),
	).filter((file) => file.kind === "idx");
	const indexes = await Promise.all(
		files.map(async ({ base }) => ({
			packName: packFileName(base, "pack"),
			idx: await fsp.readFile(`${packDir}/${packFileName(base, "idx")}`),
		})),
	);
	return indexes.filter(
		(entry): entry is { packName: string; idx: Uint8Array } =>
			isBytes(entry.idx),
	);
}

/**
 * {@link getObjectSize} for many objects at once, in few range reads: the
 * pack indexes are read once, and entries that sit near each other in a pack
 * (a tree's blobs usually do: they were written together) share one read of
 * at most 1 MiB. A delta whose header runs past its window costs one more
 * small read. Each oid maps to its size, or `null` exactly as
 * {@link getObjectSize} would answer.
 */
export async function getObjectSizes(
	repo: Repo,
	oids: readonly string[],
): Promise<Map<string, number | null>> {
	const sizes = new Map<string, number | null>(oids.map((oid) => [oid, null]));
	const read = rangeReader(repo);
	if (!read || oids.length === 0) return sizes;

	const byPack = new Map<string, Array<{ oid: string; offset: number }>>();
	const indexes = await packIndexes(repo);
	for (const oid of sizes.keys()) {
		for (const { packName, idx } of indexes) {
			const offset = findPackIndexOffset(idx, oid);
			if (offset === null) continue;
			const list = byPack.get(packName) ?? [];
			list.push({ oid, offset });
			byPack.set(packName, list);
			break;
		}
	}

	const work: Array<() => Promise<void>> = [];
	for (const [packName, entries] of byPack) {
		const packKey = `${repo.gitdir}/objects/pack/${packName}`;
		entries.sort((a, b) => a.offset - b.offset);
		const windows: Array<typeof entries> = [];
		for (const entry of entries) {
			const current = windows.at(-1);
			const first = current?.[0];
			const last = current?.at(-1);
			if (
				current &&
				first &&
				last &&
				entry.offset + ENTRY_PROBE_BYTES - first.offset <=
					Math.min(
						BATCH_MAX_SPAN_BYTES,
						(current.length + 1) * BATCH_MAX_BYTES_PER_ENTRY,
					)
			) {
				current.push(entry);
			} else {
				windows.push([entry]);
			}
		}
		for (const window of windows) {
			work.push(async () => {
				const start = window[0]?.offset ?? 0;
				const end = (window.at(-1)?.offset ?? start) + ENTRY_PROBE_BYTES;
				const bytes = await read(packKey, start, end - 1);
				if (!bytes) return;
				// Sequential: a delta's follow-up read stays inside this slot.
				for (const { oid, offset } of window) {
					sizes.set(
						oid,
						await sizeFromWindow(read, packKey, bytes, start, offset),
					);
				}
			});
		}
	}
	await runPooled(work, BATCH_MAX_IN_FLIGHT);
	return sizes;
}

async function sizeFromWindow(
	read: NonNullable<ReturnType<typeof rangeReader>>,
	packKey: string,
	window: Uint8Array,
	windowStart: number,
	offset: number,
): Promise<number | null> {
	const at = offset - windowStart;
	if (at >= window.byteLength) return null;
	const probe = window.subarray(at, at + ENTRY_PROBE_BYTES);
	const header = readEntryHeader(probe, 0);
	if (header.length > probe.byteLength) return null;
	if (header.type !== OBJ_OFS_DELTA && header.type !== OBJ_REF_DELTA) {
		return header.size;
	}
	let bodyLength: number;
	if (header.type === OBJ_REF_DELTA) {
		bodyLength = OID_BYTES;
	} else {
		const base = readOfsDeltaOffset(probe, header.length);
		if (header.length + base.length > probe.byteLength) return null;
		bodyLength = base.length;
	}
	const dataStart = offset + header.length + bodyLength;
	// The delta's opening bytes are often already in the window.
	const local = window.subarray(
		dataStart - windowStart,
		dataStart - windowStart + DELTA_PROBE_BYTES,
	);
	if (local.byteLength > 0) {
		const inflated = inflateHead(local);
		if (inflated) {
			const delta = readDeltaHeader(inflated, 0);
			if (delta.length <= inflated.byteLength) return delta.resultSize;
		}
	}
	return deltaResultSize(read, packKey, dataStart);
}

export type GitObjectType = "commit" | "tree" | "blob" | "tag";

const OBJECT_TYPE_NAMES: Readonly<Record<number, GitObjectType>> = {
	1: "commit",
	2: "tree",
	3: "blob",
	4: "tag",
};

/** Deepest delta chain followed to a base; git's own default is 50. */
const MAX_DELTA_CHAIN = 64;

/**
 * Each object's type — `null` when the repository doesn't store it — read
 * from pack entry headers (a delta's type is its base's, so chains are
 * followed header by header) and loose-object headers, never inflating an
 * object's body. For validating references by type (a tree entry that says
 * `blob` must name a blob) without reading what may be a large blob.
 *
 * Headers are read a delta level at a time for every object at once, in the
 * same batched windows as {@link getObjectSizes}; windows stay cached for the
 * call, so a base near its delta costs no further read. A `REF_DELTA` base
 * may be stored in more than one pack, each copy a delta of the other's
 * neighbour: every copy is probed, and a chain resolves through one it is
 * not already resolving.
 */
export async function getObjectTypes(
	repo: Repo,
	oids: readonly string[],
): Promise<Map<string, GitObjectType | null>> {
	const types = new Map<string, GitObjectType | null>(
		oids.map((oid) => [oid, null]),
	);
	if (types.size === 0) return types;
	const fsp = rawFs(repo);
	const packDir = `${repo.gitdir}/objects/pack`;
	const indexes = await packIndexes(repo);
	const read = rangeReader(repo);
	const locateAll = (oid: string) => {
		const found: Array<{ packName: string; offset: number }> = [];
		for (const { packName, idx } of indexes) {
			const offset = findPackIndexOffset(idx, oid);
			if (offset !== null) found.push({ packName, offset });
		}
		return found;
	};

	const looseType = async (oid: string): Promise<GitObjectType | null> => {
		const raw = await fsp
			.readFile(`${repo.gitdir}/objects/${oid.slice(0, 2)}/${oid.slice(2)}`)
			.catch((error: unknown) => {
				if ((error as { code?: string } | null)?.code === "ENOENT") return null;
				throw error;
			});
		if (!isBytes(raw)) return null;
		const head = inflateHead(raw.subarray(0, LOOSE_HEAD_PROBE_BYTES));
		if (!head) return null;
		const name = new TextDecoder().decode(head).split(" ")[0];
		return (
			Object.values(OBJECT_TYPE_NAMES).find((type) => type === name) ?? null
		);
	};

	type Probe =
		| { type: GitObjectType }
		| { baseOffset: number }
		| { baseOid: string }
		| null;
	const keyOf = (packName: string, offset: number) => `${packName}:${offset}`;
	const probes = new Map<string, Probe>();

	// Pack blocks read so far this call, newest last; bounded, oldest dropped.
	const blocks = new Map<string, Uint8Array | null>();
	let blockBytes = 0;
	const packKey = (packName: string, index: number) =>
		`${packDir}/${packName}:${index}`;
	const blockAt = async (
		packName: string,
		index: number,
	): Promise<Uint8Array | null> => {
		const key = packKey(packName, index);
		const cached = blocks.get(key);
		if (cached !== undefined) {
			blocks.delete(key);
			blocks.set(key, cached);
			return cached;
		}
		const start = index * TYPE_BLOCK_BYTES;
		const bytes = await readSpan(packName, start, start + TYPE_BLOCK_BYTES - 1);
		const value = bytes && bytes.byteLength > 0 ? bytes : null;
		blocks.set(key, value);
		blockBytes += value?.byteLength ?? 0;
		for (const [oldest, block] of blocks) {
			if (blockBytes <= TYPE_WINDOW_CACHE_BYTES) break;
			blocks.delete(oldest);
			blockBytes -= block?.byteLength ?? 0;
		}
		return value;
	};
	const probeAt = async (
		packName: string,
		offset: number,
	): Promise<Uint8Array | null> => {
		const first = Math.floor(offset / TYPE_BLOCK_BYTES);
		const block = await blockAt(packName, first);
		if (!block) return null;
		const at = offset - first * TYPE_BLOCK_BYTES;
		if (at + ENTRY_PROBE_BYTES <= block.byteLength) {
			return block.subarray(at, at + ENTRY_PROBE_BYTES);
		}
		const next = await blockAt(packName, first + 1);
		if (!next) return block.subarray(at);
		const out = new Uint8Array(ENTRY_PROBE_BYTES);
		out.set(block.subarray(at), 0);
		out.set(
			next.subarray(0, ENTRY_PROBE_BYTES - (block.byteLength - at)),
			block.byteLength - at,
		);
		return out;
	};
	const wholePacks = new Map<string, Promise<Uint8Array>>();
	const readSpan = async (packName: string, start: number, end: number) => {
		const key = `${packDir}/${packName}`;
		if (read) return read(key, start, end);
		// Without range reads, each pack is read whole at most once.
		let pack = wholePacks.get(packName);
		if (!pack) {
			pack = fsp.readFile(key) as Promise<Uint8Array>;
			wholePacks.set(packName, pack);
		}
		return (await pack).subarray(start, end + 1);
	};
	const parseProbe = (probe: Uint8Array, offset: number): Probe => {
		if (probe.byteLength === 0) return null;
		const header = readEntryHeader(probe, 0);
		if (header.length > probe.byteLength) return null;
		const named = OBJECT_TYPE_NAMES[header.type];
		if (named) return { type: named };
		if (header.type === OBJ_OFS_DELTA) {
			const base = readOfsDeltaOffset(probe, header.length);
			if (header.length + base.length > probe.byteLength) return null;
			return { baseOffset: offset - base.distance };
		}
		if (header.type === OBJ_REF_DELTA) {
			const end = header.length + OID_BYTES;
			if (end > probe.byteLength) return null;
			return { baseOid: toHex(probe.subarray(header.length, end)) };
		}
		return null;
	};

	const loose: string[] = [];
	let pending: Array<{ packName: string; offset: number }> = [];
	for (const oid of types.keys()) {
		const found = locateAll(oid);
		if (found.length === 0) loose.push(oid);
		pending.push(...found);
	}
	await runPooled(
		loose.map((oid) => async () => {
			types.set(oid, await looseType(oid));
		}),
		BATCH_MAX_IN_FLIGHT,
	);

	// One delta level per round; a probe already known is never read again,
	// so rounds end even when copies of an object delta against each other.
	for (let depth = 0; pending.length > 0 && depth <= MAX_DELTA_CHAIN; depth++) {
		await runPooled(
			pending.map(({ packName, offset }) => async () => {
				const key = keyOf(packName, offset);
				if (probes.has(key)) return;
				const probe = await probeAt(packName, offset);
				probes.set(key, probe ? parseProbe(probe, offset) : null);
			}),
			BATCH_MAX_IN_FLIGHT,
		);
		const next: Array<{ packName: string; offset: number }> = [];
		for (const { packName, offset } of pending) {
			const probe = probes.get(keyOf(packName, offset));
			if (!probe || "type" in probe) continue;
			if ("baseOffset" in probe) {
				next.push({ packName, offset: probe.baseOffset });
			} else {
				next.push(...locateAll(probe.baseOid));
			}
		}
		pending = next;
	}

	const resolve = (
		packName: string,
		offset: number,
		chain: Set<string>,
	): GitObjectType | null => {
		const key = keyOf(packName, offset);
		if (chain.has(key) || chain.size > MAX_DELTA_CHAIN) return null;
		const probe = probes.get(key);
		if (!probe) return null;
		if ("type" in probe) return probe.type;
		chain.add(key);
		try {
			if ("baseOffset" in probe) {
				return resolve(packName, probe.baseOffset, chain);
			}
			for (const base of locateAll(probe.baseOid)) {
				const type = resolve(base.packName, base.offset, chain);
				if (type) return type;
			}
			return null;
		} finally {
			chain.delete(key);
		}
	};
	for (const oid of types.keys()) {
		if (types.get(oid) !== null) continue;
		for (const found of locateAll(oid)) {
			const type = resolve(found.packName, found.offset, new Set());
			if (type) {
				types.set(oid, type);
				break;
			}
		}
	}
	return types;
}
