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
 *   {@link inflatePrefix} recovers it without inflating the object.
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
import { inflatePrefix } from "./edge-utils.js";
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

/** The most a delta header can occupy once inflated: two 10-byte varints. */
const DELTA_HEADER_MAX_BYTES = 20;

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

	const inflated = await inflatePrefix(
		new Uint8Array(compressed),
		DELTA_HEADER_MAX_BYTES,
	);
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

/** Gap between two entries that one batched read still spans. */
const BATCH_MAX_GAP_BYTES = 64 * 1024;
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
/** Header probes within this gap share one read; a window spans at most this much. */
const TYPE_PROBE_GAP_BYTES = 1024 * 1024;
const TYPE_PROBE_SPAN_BYTES = 4 * 1024 * 1024;
/** Pack blocks cached while following delta header chains for types. */
const PROBE_BLOCK_BYTES = 4 * 1024 * 1024;
const MAX_PROBE_BLOCKS = 4;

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
				entry.offset - last.offset <= BATCH_MAX_GAP_BYTES &&
				entry.offset + ENTRY_PROBE_BYTES - first.offset <= BATCH_MAX_SPAN_BYTES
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
		const inflated = await inflatePrefix(
			new Uint8Array(local),
			DELTA_HEADER_MAX_BYTES,
		);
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
	// Without range reads, each pack is read whole at most once.
	const wholePacks = new Map<string, Promise<Uint8Array>>();
	const blocks = new Map<string, Uint8Array | null>();
	const readBlock = async (
		packName: string,
		index: number,
	): Promise<Uint8Array | null> => {
		const key = `${packName}:${index}`;
		const cached = blocks.get(key);
		if (cached !== undefined) {
			blocks.delete(key);
			blocks.set(key, cached);
			return cached;
		}
		const start = index * PROBE_BLOCK_BYTES;
		const bytes = await read?.(
			`${packDir}/${packName}`,
			start,
			start + PROBE_BLOCK_BYTES - 1,
		);
		const value = bytes ?? null;
		blocks.set(key, value);
		if (blocks.size > MAX_PROBE_BLOCKS) {
			const oldest = blocks.keys().next().value;
			if (oldest !== undefined) blocks.delete(oldest);
		}
		return value;
	};
	const range = async (
		packName: string,
		start: number,
		end: number,
	): Promise<Uint8Array | null> => {
		const key = `${packDir}/${packName}`;
		if (!read) {
			let pack = wholePacks.get(packName);
			if (!pack) {
				pack = fsp.readFile(key) as Promise<Uint8Array>;
				wholePacks.set(packName, pack);
			}
			return (await pack).subarray(start, end + 1);
		}
		const first = Math.floor(start / PROBE_BLOCK_BYTES);
		const last = Math.floor(end / PROBE_BLOCK_BYTES);
		if (first === last) {
			const block = await readBlock(packName, first);
			if (!block) return null;
			const at = start - first * PROBE_BLOCK_BYTES;
			return block.subarray(at, Math.min(at + end - start + 1, block.length));
		}
		const out = new Uint8Array(end - start + 1);
		let written = 0;
		for (let index = first; index <= last; index++) {
			const block = await readBlock(packName, index);
			if (!block) return null;
			const blockStart = index * PROBE_BLOCK_BYTES;
			const from = Math.max(start, blockStart) - blockStart;
			const to = Math.min(end + 1, blockStart + block.length) - blockStart;
			if (to > from) {
				out.set(block.subarray(from, to), written);
				written += to - from;
			}
		}
		return out.subarray(0, written);
	};
	const located = new Map<
		string,
		{ packName: string; offset: number } | null
	>();
	const locate = (oid: string) => {
		const cached = located.get(oid);
		if (cached !== undefined) return cached;
		let found: { packName: string; offset: number } | null = null;
		for (const { packName, idx } of indexes) {
			const offset = findPackIndexOffset(idx, oid);
			if (offset !== null) {
				found = { packName, offset };
				break;
			}
		}
		located.set(oid, found);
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
		const head = await inflatePrefix(new Uint8Array(raw), 32);
		if (!head) return null;
		const name = new TextDecoder().decode(head).split(" ")[0];
		return (
			Object.values(OBJECT_TYPE_NAMES).find((type) => type === name) ?? null
		);
	};

	const loose: string[] = [];
	for (const oid of types.keys()) {
		if (locate(oid) === null) loose.push(oid);
	}
	await runPooled(
		loose.map((oid) => async () => {
			types.set(oid, await looseType(oid));
		}),
		BATCH_MAX_IN_FLIGHT,
	);

	interface Probe {
		type?: GitObjectType;
		baseOffset?: number;
		baseOid?: string;
	}
	const keyOf = (packName: string, offset: number) => `${packName}:${offset}`;
	const probes = new Map<string, Probe | null>();
	const parseProbe = (probe: Uint8Array, offset: number): Probe | null => {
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
			const baseOid = [...probe.subarray(header.length, end)]
				.map((byte) => byte.toString(16).padStart(2, "0"))
				.join("");
			return { baseOid };
		}
		return null;
	};

	let pending = new Map<
		string,
		{ packName: string; offset: number; depth: number }
	>();
	const addPending = (
		target: Map<string, { packName: string; offset: number; depth: number }>,
		packName: string,
		offset: number,
		depth: number,
	) => {
		if (depth > MAX_DELTA_CHAIN) return;
		const key = keyOf(packName, offset);
		if (probes.has(key)) return;
		const existing = target.get(key);
		if (!existing || depth < existing.depth) {
			target.set(key, { packName, offset, depth });
		}
	};
	for (const oid of types.keys()) {
		const found = locate(oid);
		if (found) addPending(pending, found.packName, found.offset, 0);
	}

	while (pending.size > 0) {
		const byPack = new Map<
			string,
			Array<{ key: string; offset: number; depth: number }>
		>();
		for (const [key, meta] of pending) {
			const list = byPack.get(meta.packName) ?? [];
			list.push({ key, offset: meta.offset, depth: meta.depth });
			byPack.set(meta.packName, list);
		}
		const windows: Array<{
			packName: string;
			start: number;
			end: number;
			entries: Array<{ key: string; offset: number }>;
		}> = [];
		for (const [packName, entries] of byPack) {
			entries.sort((a, b) => a.offset - b.offset);
			const packWindows: typeof windows = [];
			for (const entry of entries) {
				const current = packWindows.at(-1);
				const entryEnd = entry.offset + ENTRY_PROBE_BYTES;
				const lastOffset = current?.entries.at(-1)?.offset;
				if (
					current &&
					lastOffset !== undefined &&
					entry.offset - lastOffset <= TYPE_PROBE_GAP_BYTES &&
					entryEnd - current.start <= TYPE_PROBE_SPAN_BYTES
				) {
					current.end = Math.max(current.end, entryEnd);
					current.entries.push({ key: entry.key, offset: entry.offset });
				} else {
					packWindows.push({
						packName,
						start: entry.offset,
						end: entryEnd,
						entries: [{ key: entry.key, offset: entry.offset }],
					});
				}
			}
			windows.push(...packWindows);
		}
		const results = new Map<string, Probe | null>();
		await runPooled(
			windows.map((window) => async () => {
				const bytes = await range(
					window.packName,
					window.start,
					window.end - 1,
				);
				if (!bytes || bytes.byteLength === 0) {
					for (const entry of window.entries) results.set(entry.key, null);
					return;
				}
				for (const entry of window.entries) {
					const at = entry.offset - window.start;
					results.set(
						entry.key,
						parseProbe(
							bytes.subarray(at, at + ENTRY_PROBE_BYTES),
							entry.offset,
						),
					);
				}
			}),
			BATCH_MAX_IN_FLIGHT,
		);
		const next = new Map<
			string,
			{ packName: string; offset: number; depth: number }
		>();
		for (const meta of pending.values()) {
			const key = keyOf(meta.packName, meta.offset);
			const result = results.get(key) ?? null;
			probes.set(key, result);
			if (!result) continue;
			if (result.baseOffset !== undefined) {
				addPending(next, meta.packName, result.baseOffset, meta.depth + 1);
			} else if (result.baseOid !== undefined) {
				const base = locate(result.baseOid);
				if (base) {
					addPending(next, base.packName, base.offset, meta.depth + 1);
				}
			}
		}
		pending = next;
	}

	const resolve = (
		packName: string,
		offset: number,
		depth: number,
	): GitObjectType | null => {
		if (depth > MAX_DELTA_CHAIN) return null;
		const probe = probes.get(keyOf(packName, offset));
		if (!probe) return null;
		if (probe.type) return probe.type;
		if (probe.baseOffset !== undefined) {
			return resolve(packName, probe.baseOffset, depth + 1);
		}
		if (probe.baseOid !== undefined) {
			const base = locate(probe.baseOid);
			return base ? resolve(base.packName, base.offset, depth + 1) : null;
		}
		return null;
	};
	for (const oid of types.keys()) {
		const found = locate(oid);
		if (found) types.set(oid, resolve(found.packName, found.offset, 0));
	}
	return types;
}
