/**
 * Reading objects out of packs by range, so a repository is never loaded into
 * memory whole.
 *
 * A pack is addressed through its `.idx` (a few hundred KiB even at the object
 * cap): the index gives an object's offset, the next offset in the pack gives
 * the end of its entry, and one range read returns exactly that entry. Deltas
 * are resolved by following their bases the same way. Only the objects asked
 * for, and the bases they need, ever leave the store.
 *
 * Entries inflate synchronously with pako: on Workers a `DecompressionStream`
 * fed bytes past the end of the zlib stream (an entry's range can run into an
 * omitted duplicate) errors or stalls instead of yielding its output.
 */
import pako from "pako";
import { concat, toHex } from "./edge-utils.js";
import { rawFs } from "./http/types.js";
import type { Repo } from "./ops/types.js";
import {
	OBJ_BLOB,
	OBJ_COMMIT,
	OBJ_OFS_DELTA,
	OBJ_REF_DELTA,
	OBJ_TAG,
	OBJ_TREE,
	OID_BYTES,
	readEntryHeader,
	readOfsDeltaOffset,
} from "./pack-entry.js";
import { packFileName, parsePackDirectory } from "./pack-files.js";
import { findPackIndexOffset } from "./pack-index.js";

export type GitObjectType = "commit" | "tree" | "blob" | "tag";

export interface PackedObject {
	type: GitObjectType;
	content: Uint8Array<ArrayBuffer>;
}

/** A single object, or the objects it was stored against, exceeds the size cap. */
export class ObjectTooLargeError extends Error {
	constructor(
		readonly oid: string | null,
		readonly size: number,
		readonly limit: number,
	) {
		super(
			`object${oid ? ` ${oid}` : ""} is ${size} bytes, over the ${limit} byte limit`,
		);
		this.name = "ObjectTooLargeError";
	}
}

/** The pack bytes were not what the index promised. */
export class CorruptPackError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "CorruptPackError";
	}
}

/** A pack named by the listing is gone: a repack removed it mid-read. */
export class PackVanishedError extends Error {
	constructor(readonly packKey: string) {
		super(`pack ${packKey} is no longer stored`);
		this.name = "PackVanishedError";
	}
}

/** The largest object any read, push or fork accepts: 32 MiB. */
export const MAX_OBJECT_BYTES = 32 * 1024 * 1024;

/** Deepest delta chain followed to a base; git's own default is 50. */
const MAX_DELTA_DEPTH = 64;
/** Range reads one batch keeps in flight at once. */
const BATCH_IN_FLIGHT = 8;
/**
 * A single object read (outside a batched prefetch) fetches the whole aligned
 * block around the entry, so walks over nearby objects and delta-base chains
 * hit memory instead of issuing one range request per object.
 */
const READ_BLOCK_BYTES = 1024 * 1024;
/** Blocks one prefetch fetches at most. */
const MAX_READ_BLOCKS = 12;
/**
 * Pack blocks kept per isolate, across readers, requests and repositories.
 * Pack files never change under a name, so a block is valid until evicted;
 * `repoFor` builds a reader per call, so a per-reader cache lost every block.
 */
const BLOCK_CACHE_BYTES = 24 * 1024 * 1024;
/** Resolved objects kept for delta bases and repeated reads (per isolate). */
const RESOLVED_CACHE_BYTES = 8 * 1024 * 1024;
/** What a cached entry is charged at least, for its key and bookkeeping. */
const CACHE_ENTRY_OVERHEAD_BYTES = 256;
/** Only objects up to this size are worth keeping resolved. */
const RESOLVED_CACHE_ENTRY_BYTES = 512 * 1024;
const PACK_TRAILER_BYTES = 20;

const TYPE_BY_BITS: Readonly<Record<number, GitObjectType>> = {
	[OBJ_COMMIT]: "commit",
	[OBJ_TREE]: "tree",
	[OBJ_BLOB]: "blob",
	[OBJ_TAG]: "tag",
};

export interface PackInfo {
	readonly base: string;
	readonly key: string;
	readonly size: number;
	readonly idx: Uint8Array;
	/** Entry offsets, ascending: an entry ends where the next one starts. */
	readonly offsets: Float64Array;
	readonly count: number;
}

/** Everything `PackReader`s of one repository share across requests. */
interface SharedPackState {
	/** Namespaces this repository's entries in the isolate-wide caches. */
	id: number;
	packs: Map<string, PackInfo>;
}

const SHARED = Symbol.for("git-fs-s3.pack-reader");
let nextSharedId = 0;

/**
 * Isolate-wide byte-bounded LRU. Only settled values are shared: a pending
 * read belongs to the request that started it, and a cancelled request may
 * never settle its promise.
 */
class ByteLru<T> {
	private readonly entries = new Map<string, { value: T; bytes: number }>();
	private total = 0;

	constructor(private readonly budget: number) {}

	get(key: string): T | undefined {
		const entry = this.entries.get(key);
		if (!entry) return undefined;
		this.entries.delete(key);
		this.entries.set(key, entry);
		return entry.value;
	}

	has(key: string): boolean {
		return this.entries.has(key);
	}

	set(key: string, value: T, bytes: number): void {
		const prior = this.entries.get(key);
		if (prior) {
			this.entries.delete(key);
			this.total -= prior.bytes;
		}
		this.entries.set(key, { value, bytes });
		this.total += bytes;
		for (const [oldest, entry] of this.entries) {
			if (this.total <= this.budget) break;
			this.entries.delete(oldest);
			this.total -= entry.bytes;
		}
	}
}

const blockCache = new ByteLru<Uint8Array>(BLOCK_CACHE_BYTES);
const resolvedCache = new ByteLru<PackedObject>(RESOLVED_CACHE_BYTES);

function sharedState(repo: Repo): SharedPackState {
	const holder = repo.cache as { [SHARED]?: SharedPackState } | undefined;
	const existing = holder?.[SHARED];
	if (existing) return existing;
	const created: SharedPackState = {
		id: nextSharedId++,
		packs: new Map(),
	};
	if (holder) holder[SHARED] = created;
	return created;
}

/** The `.idx` fanout's last slot is the object count; offsets follow the names and CRCs. */
function offsetTable(idx: Uint8Array): {
	count: number;
	offsets: Float64Array;
} {
	const view = new DataView(idx.buffer, idx.byteOffset, idx.byteLength);
	const namesStart = 8 + 256 * 4;
	if (
		idx.byteLength < namesStart ||
		view.getUint32(0) !== 0xff744f63 ||
		view.getUint32(4) !== 2
	) {
		throw new CorruptPackError("unsupported pack index format");
	}
	const count = view.getUint32(namesStart - 4);
	const offsetsStart = namesStart + count * OID_BYTES + count * 4;
	if (idx.byteLength < offsetsStart + count * 4) {
		throw new CorruptPackError("truncated pack index");
	}
	const offsets = new Float64Array(count);
	for (let i = 0; i < count; i++) {
		const offset = view.getUint32(offsetsStart + i * 4);
		if (offset & 0x80000000) {
			throw new CorruptPackError("pack index with 64-bit offsets");
		}
		offsets[i] = offset;
	}
	offsets.sort();
	return { count, offsets };
}

/** First index in `sorted` whose value is greater than `value`. */
function upperBound(sorted: Float64Array, value: number): number {
	let lo = 0;
	let hi = sorted.length;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		if ((sorted[mid] as number) <= value) lo = mid + 1;
		else hi = mid;
	}
	return lo;
}

/** Where the entry at `offset` ends: the next entry's start, or the trailer. */
/** One pack entry's identity, for caches and delta-chain bookkeeping. */
function entryKey(pack: PackInfo, offset: number): string {
	return `${pack.base}:${offset}`;
}

function blockKey(
	shared: SharedPackState,
	pack: PackInfo,
	blockBytes: number,
	index: number,
): string {
	return `${shared.id}:${pack.key}:${blockBytes}:${index}`;
}

export function entryEnd(pack: PackInfo, offset: number): number {
	const next = upperBound(pack.offsets, offset);
	return next < pack.offsets.length
		? (pack.offsets[next] as number)
		: pack.size - PACK_TRAILER_BYTES;
}

/** Apply a git delta (`gitformat-pack(5)`) to `base`. */
export function applyDelta(
	base: Uint8Array,
	delta: Uint8Array,
): Uint8Array<ArrayBuffer> {
	let pos = 0;
	const varint = (): number => {
		let value = 0;
		let shift = 0;
		for (;;) {
			const byte = delta[pos++];
			if (byte === undefined) throw new CorruptPackError("truncated delta");
			value += (byte & 0x7f) * 2 ** shift;
			shift += 7;
			if (!(byte & 0x80)) return value;
			if (shift > 35) throw new CorruptPackError("oversized delta header");
		}
	};
	const baseSize = varint();
	if (baseSize !== base.length) {
		throw new CorruptPackError(
			`delta expects a ${baseSize} byte base, got ${base.length}`,
		);
	}
	const resultSize = varint();
	if (resultSize > MAX_OBJECT_BYTES) {
		throw new ObjectTooLargeError(null, resultSize, MAX_OBJECT_BYTES);
	}
	const out = new Uint8Array(resultSize);
	let written = 0;
	while (pos < delta.length) {
		const command = delta[pos++] as number;
		if (command & 0x80) {
			let offset = 0;
			let size = 0;
			for (let bit = 0; bit < 4; bit++) {
				if (command & (1 << bit)) {
					offset += (delta[pos++] as number) * 2 ** (8 * bit);
				}
			}
			for (let bit = 0; bit < 3; bit++) {
				if (command & (0x10 << bit)) {
					size += (delta[pos++] as number) * 2 ** (8 * bit);
				}
			}
			if (size === 0) size = 0x10000;
			if (offset + size > base.length || written + size > resultSize) {
				throw new CorruptPackError("delta copy out of range");
			}
			out.set(base.subarray(offset, offset + size), written);
			written += size;
		} else if (command !== 0) {
			if (pos + command > delta.length || written + command > resultSize) {
				throw new CorruptPackError("delta insert out of range");
			}
			out.set(delta.subarray(pos, pos + command), written);
			pos += command;
			written += command;
		} else {
			throw new CorruptPackError("delta with a reserved command");
		}
	}
	if (written !== resultSize) {
		throw new CorruptPackError("delta result has the wrong size");
	}
	return out;
}

type RangeRead = (
	key: string,
	start: number,
	end: number,
) => Promise<Uint8Array | null>;

interface Located {
	pack: PackInfo;
	offset: number;
}

export interface PackReaderOptions {
	maxObjectBytes?: number;
}

/**
 * Reads objects from one repository's packs. Cheap to create: the parsed
 * indexes live in the repository's `cache` object, so only the directory
 * listing is repeated per reader.
 */
export class PackReader {
	private readonly shared: SharedPackState;
	private readonly read: RangeRead;
	private readonly maxObjectBytes: number;
	private listing: Promise<PackInfo[]> | null = null;
	/** Whether a listing was taken from the ref snapshot already. */
	private usedSnapshotPacks = false;
	/** This reader's in-flight block reads, so its concurrent reads share one. */
	private readonly pending = new Map<string, Promise<Uint8Array>>();

	constructor(
		private readonly repo: Repo,
		options: PackReaderOptions = {},
	) {
		this.shared = sharedState(repo);
		this.maxObjectBytes = options.maxObjectBytes ?? MAX_OBJECT_BYTES;
		const promises = rawFs(repo) as unknown as { getRange?: RangeRead };
		if (!promises.getRange) {
			throw new TypeError(
				"Reading packs by range needs a store with range reads (`getRange`)",
			);
		}
		this.read = promises.getRange.bind(promises);
	}

	get packDir(): string {
		return `${this.repo.gitdir}/objects/pack`;
	}

	/** List the packs now, replacing the listing this reader remembered. */
	refresh(entries?: readonly string[]): Promise<PackInfo[]> {
		const listing = this.listOnceMore(entries);
		this.listing = listing;
		// A failed listing is not remembered: the next read lists again.
		listing.catch(() => {
			if (this.listing === listing) this.listing = null;
		});
		return listing;
	}

	packs(entries?: readonly string[]): Promise<PackInfo[]> {
		return this.listing ?? this.refresh(entries);
	}

	/** A pack removed between the LIST and its reads (a repack) costs one more LIST. */
	private async listOnceMore(entries?: readonly string[]): Promise<PackInfo[]> {
		try {
			return await this.list(entries);
		} catch (error) {
			if ((error as { code?: string } | null)?.code !== "ENOENT") throw error;
			return this.list();
		}
	}

	/** Drop the remembered listing; the next read lists the packs again. */
	forgetListing(): void {
		this.listing = null;
	}

	/**
	 * The pack directory's entries. With a pack manifest, the first listing is
	 * the one read with the refs and later ones ask the manifest again, so no
	 * read lists the object store; without one, the directory is listed.
	 */
	private async packEntries(): Promise<readonly string[]> {
		const refStore = this.repo.refStore;
		if (refStore?.packKeys) {
			let keys: string[] | undefined;
			if (!this.usedSnapshotPacks) {
				this.usedSnapshotPacks = true;
				keys = (await refStore.snapshot()).packs;
			}
			return this.manifestEntries(keys ?? (await refStore.packKeys()));
		}
		return rawFs(this.repo)
			.readdir(this.packDir)
			.catch((error: unknown) => {
				if ((error as { code?: string } | null)?.code === "ENOENT") return [];
				throw error;
			});
	}

	private manifestEntries(keys: readonly string[]): string[] {
		const prefix = `${this.packDir}/`;
		return keys.flatMap((key) => {
			const name = key.startsWith(prefix) ? key.slice(prefix.length) : null;
			const base = name?.endsWith(".pack") ? name.slice(0, -5) : null;
			if (!base || base.includes("/")) {
				throw new CorruptPackError(
					`pack manifest names ${key}, outside ${prefix}`,
				);
			}
			return [packFileName(base, "pack"), packFileName(base, "idx")];
		});
	}

	private async list(directory?: readonly string[]): Promise<PackInfo[]> {
		const fsp = rawFs(this.repo);
		const entries = directory ?? (await this.packEntries());
		const files = parsePackDirectory(entries);
		const packBases = new Set(
			files.filter((file) => file.kind === "pack").map((file) => file.base),
		);
		const bases = files
			.filter((file) => file.kind === "idx" && packBases.has(file.base))
			.map((file) => file.base);
		const live = new Set(bases);
		for (const known of this.shared.packs.keys()) {
			if (!live.has(known)) this.shared.packs.delete(known);
		}
		return Promise.all(
			bases.map(async (base) => {
				const cached = this.shared.packs.get(base);
				if (cached) return cached;
				const key = `${this.packDir}/${packFileName(base, "pack")}`;
				const [idx, stat] = await Promise.all([
					fsp.readFile(`${this.packDir}/${packFileName(base, "idx")}`),
					fsp.stat(key),
				]);
				if (typeof idx === "string") {
					throw new CorruptPackError("pack index read as text");
				}
				const { count, offsets } = offsetTable(idx);
				const info: PackInfo = {
					base,
					key,
					size: (stat as { size: number }).size,
					idx,
					offsets,
					count,
				};
				this.shared.packs.set(base, info);
				return info;
			}),
		);
	}

	/** Every pack and offset holding `oid`, in pack order. */
	async locateAll(oid: string): Promise<Located[]> {
		const found: Located[] = [];
		for (const pack of await this.packs()) {
			const offset = findPackIndexOffset(pack.idx, oid);
			if (offset !== null) found.push({ pack, offset });
		}
		return found;
	}

	/** The first pack and offset holding `oid`, or null. */
	async locate(oid: string): Promise<Located | null> {
		for (const pack of await this.packs()) {
			const offset = findPackIndexOffset(pack.idx, oid);
			if (offset !== null) return { pack, offset };
		}
		return null;
	}

	async has(oid: string): Promise<boolean> {
		return (await this.locate(oid)) !== null;
	}

	/** Every oid with the given hex prefix (for short-id expansion). */
	async oidsWithPrefix(prefix: string): Promise<string[]> {
		const found: string[] = [];
		const first = Number.parseInt(prefix.slice(0, 2), 16);
		if (Number.isNaN(first)) return found;
		for (const pack of await this.packs()) {
			const view = new DataView(
				pack.idx.buffer,
				pack.idx.byteOffset,
				pack.idx.byteLength,
			);
			const namesStart = 8 + 256 * 4;
			const lo = first === 0 ? 0 : view.getUint32(8 + (first - 1) * 4);
			const hi = view.getUint32(8 + first * 4);
			for (let i = lo; i < hi; i++) {
				const at = namesStart + i * OID_BYTES;
				const oid = toHex(pack.idx.subarray(at, at + OID_BYTES));
				if (oid.startsWith(prefix)) found.push(oid);
			}
		}
		return found;
	}

	/** The object `oid`, or null when no pack holds it. */
	async readObject(oid: string): Promise<PackedObject | null> {
		const located = await this.locate(oid);
		if (!located) return null;
		return this.readAt(located.pack, located.offset, 0, oid, new Set());
	}

	/**
	 * Many objects at once. Entries near each other in a pack share one range
	 * read, so a tree's worth of lookups costs a handful of requests, not one
	 * each. Absent oids are missing from the result.
	 */
	async readObjects(
		oids: readonly string[],
	): Promise<Map<string, PackedObject>> {
		const found = new Map<string, PackedObject>();
		const targets: Array<{ oid: string; located: Located }> = [];
		for (const oid of oids) {
			const located = await this.locate(oid);
			if (located) targets.push({ oid, located });
		}
		await this.prefetch(targets.map((target) => target.located));
		for (let i = 0; i < targets.length; i += 64) {
			await Promise.all(
				targets.slice(i, i + 64).map(async ({ oid, located }) => {
					found.set(
						oid,
						await this.readAt(located.pack, located.offset, 0, oid, new Set()),
					);
				}),
			);
		}
		return found;
	}

	/**
	 * Fetch the blocks holding `targets`, a few at a time, so the reads that
	 * follow hit memory. Blocks outlive the batch: a walk's next level usually
	 * lands in the same blocks, so a whole-history walk costs about one read
	 * per block of the regions it touches rather than one per object.
	 */
	private async prefetch(targets: readonly Located[]): Promise<void> {
		const missing = new Map<
			string,
			{ pack: PackInfo; blockBytes: number; index: number }
		>();
		for (const { pack, offset } of targets) {
			const end = entryEnd(pack, offset);
			if (end - offset > READ_BLOCK_BYTES) continue;
			const blockBytes = this.blockBytes(pack);
			const last = Math.floor((end - 1) / blockBytes);
			for (
				let index = Math.floor(offset / blockBytes);
				index <= last;
				index++
			) {
				const key = blockKey(this.shared, pack, blockBytes, index);
				// `get` refreshes recency, so this batch's misses can't evict its hits.
				if (
					blockCache.get(key) === undefined &&
					!this.pending.has(key) &&
					missing.size < MAX_READ_BLOCKS
				) {
					missing.set(key, { pack, blockBytes, index });
				}
			}
		}
		const tasks = [...missing.values()];
		let next = 0;
		const worker = async () => {
			while (next < tasks.length) {
				const task = tasks[next++];
				if (task) await this.readBlock(task.pack, task.blockBytes, task.index);
			}
		};
		await Promise.all(
			Array.from({ length: Math.min(BATCH_IN_FLIGHT, tasks.length) }, worker),
		);
	}

	/** Bytes `start` (inclusive) to `end` (exclusive) of a pack. */
	async readRange(
		pack: PackInfo,
		start: number,
		end: number,
	): Promise<Uint8Array> {
		const bytes = await this.read(pack.key, start, end - 1);
		if (!bytes) throw new PackVanishedError(pack.key);
		return bytes;
	}

	private async entryBytes(
		pack: PackInfo,
		start: number,
		end: number,
	): Promise<Uint8Array> {
		const length = end - start;
		if (length > READ_BLOCK_BYTES) {
			const bytes = await this.read(pack.key, start, end - 1);
			if (!bytes || bytes.length < length) {
				throw new PackVanishedError(pack.key);
			}
			return bytes.subarray(0, length);
		}
		const blockBytes = this.blockBytes(pack);
		const firstBlock = Math.floor(start / blockBytes);
		const lastBlock = Math.floor((end - 1) / blockBytes);
		if (firstBlock === lastBlock) {
			const block = await this.readBlock(pack, blockBytes, firstBlock);
			const at = start - firstBlock * blockBytes;
			if (at + length > block.length) throw new PackVanishedError(pack.key);
			return block.subarray(at, at + length);
		}
		const out = new Uint8Array(length);
		let written = 0;
		for (let index = firstBlock; index <= lastBlock; index++) {
			const block = await this.readBlock(pack, blockBytes, index);
			const blockStart = index * blockBytes;
			const from = Math.max(start, blockStart) - blockStart;
			const to = Math.min(end, blockStart + block.length) - blockStart;
			out.set(block.subarray(from, to), written);
			written += to - from;
		}
		if (written !== length) throw new PackVanishedError(pack.key);
		return out;
	}

	private blockBytes(pack: PackInfo): number {
		return Math.min(
			READ_BLOCK_BYTES,
			Math.max(16 * 1024, Math.floor((pack.size - PACK_TRAILER_BYTES) / 4)),
		);
	}

	private async readBlock(
		pack: PackInfo,
		blockBytes: number,
		index: number,
	): Promise<Uint8Array> {
		const key = blockKey(this.shared, pack, blockBytes, index);
		const cached = blockCache.get(key);
		if (cached) return cached;
		const inFlight = this.pending.get(key);
		if (inFlight) return inFlight;
		const start = index * blockBytes;
		const end = Math.min(start + blockBytes, pack.size - PACK_TRAILER_BYTES);
		const read = this.read(pack.key, start, end - 1)
			.then((bytes) => {
				if (!bytes || bytes.length !== end - start) {
					throw new PackVanishedError(pack.key);
				}
				blockCache.set(key, bytes, bytes.length);
				return bytes;
			})
			.finally(() => this.pending.delete(key));
		this.pending.set(key, read);
		return read;
	}

	private async readAt(
		pack: PackInfo,
		offset: number,
		depth: number,
		oid: string | null,
		chain: ReadonlySet<string>,
	): Promise<PackedObject> {
		if (depth > MAX_DELTA_DEPTH) {
			throw new CorruptPackError("delta chain is too deep");
		}
		const key = entryKey(pack, offset);
		const hit = resolvedCache.get(this.resolvedKey(key));
		if (hit) return hit;
		const next = new Set(chain);
		next.add(key);

		const endOffset = entryEnd(pack, offset);
		const bytes = await this.entryBytes(pack, offset, endOffset);
		const header = readEntryHeader(bytes, 0);
		if (header.length > bytes.length) {
			throw new CorruptPackError(
				`truncated entry at ${offset} in ${pack.base}`,
			);
		}
		if (header.size > this.maxObjectBytes) {
			throw new ObjectTooLargeError(oid, header.size, this.maxObjectBytes);
		}
		let bodyStart = header.length;
		let resolved: PackedObject;
		if (header.type === OBJ_OFS_DELTA || header.type === OBJ_REF_DELTA) {
			let base: PackedObject | undefined;
			if (header.type === OBJ_OFS_DELTA) {
				const ofs = readOfsDeltaOffset(bytes, bodyStart);
				bodyStart += ofs.length;
				base = await this.readAt(
					pack,
					offset - ofs.distance,
					depth + 1,
					null,
					next,
				);
			} else {
				const baseOid = toHex(bytes.subarray(bodyStart, bodyStart + OID_BYTES));
				bodyStart += OID_BYTES;
				// A thin push can re-send an object an older pack already holds,
				// as a delta against an object the older pack stores as a delta
				// against it. Try every copy not already on this chain.
				let failure: unknown;
				for (const located of await this.locateAll(baseOid)) {
					if (next.has(entryKey(located.pack, located.offset))) continue;
					try {
						base = await this.readAt(
							located.pack,
							located.offset,
							depth + 1,
							baseOid,
							next,
						);
						break;
					} catch (error) {
						failure ??= error;
					}
				}
				if (!base) {
					throw failure instanceof ObjectTooLargeError
						? failure
						: new CorruptPackError(`delta base ${baseOid} is not stored`);
				}
			}
			const delta = inflateExactly(bytes.subarray(bodyStart), header.size);
			resolved = { type: base.type, content: applyDelta(base.content, delta) };
		} else {
			const type = TYPE_BY_BITS[header.type];
			if (!type) {
				throw new CorruptPackError(`unknown entry type ${header.type}`);
			}
			resolved = {
				type,
				content: inflateExactly(bytes.subarray(bodyStart), header.size),
			};
		}
		this.remember(key, resolved);
		return resolved;
	}

	private resolvedKey(entry: string): string {
		return `${this.shared.id}:${entry}`;
	}

	private remember(key: string, object: PackedObject): void {
		if (object.content.length > RESOLVED_CACHE_ENTRY_BYTES) return;
		resolvedCache.set(
			this.resolvedKey(key),
			object,
			Math.max(object.content.length, CACHE_ENTRY_OVERHEAD_BYTES),
		);
	}
}

/**
 * Inflate a zlib stream that must produce exactly `size` bytes. Bytes after
 * the stream's end are ignored: the range read for an entry may run into an
 * omitted duplicate entry that follows it.
 */
function inflateExactly(
	data: Uint8Array,
	size: number,
): Uint8Array<ArrayBuffer> {
	const out = new Uint8Array(size);
	if (size === 0) return out;
	let written = 0;
	const inflator = new pako.Inflate({
		windowBits: 15,
		chunkSize: Math.min(Math.max(size, 1024), 64 * 1024),
	});
	inflator.onData = (chunk) => {
		if (written + chunk.length > size) {
			throw new CorruptPackError(
				`entry inflates past the ${size} bytes its header says`,
			);
		}
		out.set(chunk, written);
		written += chunk.length;
	};
	inflator.push(data, 2);
	if (!inflator.ended || written !== size) {
		throw new CorruptPackError(
			`entry inflated to ${written} bytes, its header says ${size}`,
		);
	}
	return out;
}

/** `<type> <size>\0<content>`: the form an object's id is the SHA-1 of. */
export function wrapObject(object: PackedObject): Uint8Array<ArrayBuffer> {
	const header = new TextEncoder().encode(
		`${object.type} ${object.content.length}\0`,
	);
	return concat(header, object.content);
}

const repoReaders = new WeakMap<Repo["fs"], PackReader>();

/** Make `reader` the one {@link getPackReader} returns for repos on `fs`. */
export function registerPackReader(fs: Repo["fs"], reader: PackReader): void {
	repoReaders.set(fs, reader);
}

/**
 * The reader for `repo`'s packs: a packed-objects repo's own reader, so every
 * read through that repo shares one pack listing; otherwise a new one.
 */
export function getPackReader(
	repo: Repo,
	options?: PackReaderOptions,
): PackReader {
	const registered = options ? undefined : repoReaders.get(repo.fs);
	return registered ?? new PackReader(repo, options);
}
