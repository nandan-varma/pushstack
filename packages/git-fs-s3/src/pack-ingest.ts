import pako from "pako";
import { crc32 } from "./crc32.js";
import { encodeUtf8, sha1, toHex } from "./edge-utils.js";
import { type HttpHooks, rawFs, runStep } from "./http/types.js";
import type { Repo } from "./ops/types.js";
import {
	OBJ_BLOB,
	OBJ_COMMIT,
	OBJ_OFS_DELTA,
	OBJ_REF_DELTA,
	OBJ_TAG,
	OBJ_TREE,
	OID_BYTES,
	readDeltaHeader,
	readEntryHeader,
	readOfsDeltaOffset,
} from "./pack-entry.js";
import { type PackIdxEntry, writePackIdx } from "./pack-idx-write.js";
import {
	CorruptPackError,
	type GitObjectType,
	ObjectTooLargeError,
	type PackedObject,
	PackReader,
} from "./pack-reader.js";
import { invalidatePackedObjects } from "./packed-objects-fs.js";
import { Sha1 } from "./sha1.js";
import type { GitFsClient, Stat } from "./types.js";

export interface IngestLimits {
	maxPackBytes: number;
	maxObjects: number;
	maxObjectBytes: number;
	maxInflatedBytes: number;
}

export class IngestLimitError extends Error {
	constructor(
		readonly kind: "pack-bytes" | "objects" | "object-bytes" | "inflated-bytes",
		readonly limit: number,
	) {
		super(`pack exceeds ${kind} limit (${limit})`);
		this.name = "IngestLimitError";
	}
}

export class IngestFormatError extends Error {
	constructor(message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "IngestFormatError";
	}
}

export interface IngestedPack {
	base: string;
	size: number;
	objectCount: number;
	oids: string[];
	idx: Uint8Array<ArrayBuffer>;
	entries: PackIdxEntry[];
	packKey: string;
	idxKey: string;
}

const HEADER_BYTES = 12;
const MAX_DELTA_DEPTH = 64;
const BASE_CACHE_BYTES = 8 * 1024 * 1024;
const RANGE_BYTES = 1024 * 1024;
const WHOLE_TYPES: Readonly<Record<number, GitObjectType>> = {
	[OBJ_COMMIT]: "commit",
	[OBJ_TREE]: "tree",
	[OBJ_BLOB]: "blob",
	[OBJ_TAG]: "tag",
};

interface Entry {
	offset: number;
	size: number;
	start: number;
	end: number;
	crc32: number;
	type?: GitObjectType;
	base?: string | number;
	oid?: string;
	depth: number;
	source?: Entry | string;
}

class EntryInflate {
	private readonly inflate = new pako.Inflate({
		windowBits: 15,
		chunkSize: 16 * 1024,
	});
	private length = 0;

	constructor(
		private readonly size: number,
		onData: (data: Uint8Array, offset: number) => void,
	) {
		this.inflate.onData = (chunk) => {
			const offset = this.length;
			this.length += chunk.length;
			if (this.length > this.size) {
				throw new IngestFormatError("entry inflated beyond its declared size");
			}
			onData(chunk, offset);
		};
	}

	get ended(): boolean {
		return this.inflate.ended;
	}

	push(bytes: Uint8Array): number {
		if (!this.inflate.push(bytes, false)) {
			throw new IngestFormatError(`invalid zlib entry: ${this.inflate.msg}`);
		}
		if (this.ended && this.length !== this.size) {
			throw new IngestFormatError(
				"entry inflated to less than its declared size",
			);
		}
		return bytes.length - this.inflate.strm.avail_in;
	}
}

class PackScanner {
	readonly header = new Uint8Array(HEADER_BYTES);
	readonly checksum = new Uint8Array(OID_BYTES);
	readonly entries: Entry[] = [];
	headerBytes = 0;
	objectCount?: number;
	size = 0;
	inflated = 0;

	private readonly hash = new Sha1();
	private checksumBytes = 0;
	private pending?: Entry;
	private readonly metadata = new Uint8Array(OID_BYTES);
	private metadataBytes = 0;
	private bits?: number;
	private inflater?: EntryInflate;
	private wrapped?: Uint8Array<ArrayBuffer>;

	constructor(private readonly limits: IngestLimits) {}

	async push(bytes: Uint8Array): Promise<void> {
		const start = this.size;
		this.size += bytes.length;
		if (this.size > this.limits.maxPackBytes) {
			throw new IngestLimitError("pack-bytes", this.limits.maxPackBytes);
		}
		let at = 0;
		if (this.objectCount === undefined) {
			at = Math.min(bytes.length, HEADER_BYTES - this.headerBytes);
			this.header.set(bytes.subarray(0, at), this.headerBytes);
			this.headerBytes += at;
			if (this.headerBytes < HEADER_BYTES) return;
			const view = new DataView(this.header.buffer);
			if (view.getUint32(0) !== 0x5041434b || view.getUint32(4) !== 2) {
				throw new IngestFormatError("expected a version 2 PACK header");
			}
			this.objectCount = view.getUint32(8);
			if (this.objectCount > this.limits.maxObjects) {
				throw new IngestLimitError("objects", this.limits.maxObjects);
			}
			this.hash.update(this.header);
		}

		while (at < bytes.length && this.entries.length < this.objectCount) {
			this.pending ??= {
				offset: start + at,
				start: 0,
				end: 0,
				size: 0,
				crc32: 0,
				depth: 0,
			};
			const entry = this.pending;
			const inflater = this.inflater;
			if (!inflater) {
				const byte = bytes[at] as number;
				this.record(entry, bytes.subarray(at, at + 1));
				at++;
				if (this.readMetadata(entry, byte)) {
					entry.start = start + at;
					this.beginInflate(entry);
				}
				continue;
			}
			const used = inflater.push(bytes.subarray(at));
			this.record(entry, bytes.subarray(at, at + used));
			at += used;
			if (inflater.ended) {
				entry.end = start + at;
				if (this.wrapped) entry.oid = await sha1(this.wrapped);
				this.entries.push(entry);
				this.wrapped = undefined;
				this.pending = undefined;
				this.inflater = undefined;
				this.bits = undefined;
			}
		}

		if (at < bytes.length) {
			const trailer = bytes.subarray(at);
			if (this.checksumBytes + trailer.length > OID_BYTES) {
				throw new IngestFormatError("trailing bytes after pack checksum");
			}
			this.checksum.set(trailer, this.checksumBytes);
			this.checksumBytes += trailer.length;
		}
	}

	finish(): void {
		if (this.checksumBytes !== OID_BYTES)
			throw new IngestFormatError("truncated pack");
		const digest = this.hash.digest();
		if (digest.some((byte, index) => byte !== this.checksum[index])) {
			throw new IngestFormatError("pack checksum mismatch");
		}
	}

	private record(entry: Entry, bytes: Uint8Array): void {
		entry.crc32 = crc32(bytes, entry.crc32);
		this.hash.update(bytes);
	}

	private readMetadata(entry: Entry, byte: number): boolean {
		this.metadata[this.metadataBytes++] = byte;
		if (this.bits === OBJ_REF_DELTA) {
			if (this.metadataBytes < OID_BYTES) return false;
			entry.base = toHex(this.metadata);
		} else {
			if (byte & 0x80) {
				if (this.metadataBytes >= 8)
					throw new IngestFormatError("invalid pack entry varint");
				return false;
			}
			const metadata = this.metadata.subarray(0, this.metadataBytes);
			if (this.bits === OBJ_OFS_DELTA) {
				const { distance } = readOfsDeltaOffset(metadata, 0);
				if (
					!Number.isSafeInteger(distance) ||
					distance <= 0 ||
					entry.offset - distance < HEADER_BYTES
				) {
					throw new IngestFormatError("invalid OFS_DELTA base offset");
				}
				entry.base = entry.offset - distance;
			} else {
				const { type, size } = readEntryHeader(metadata, 0);
				if (!Number.isSafeInteger(size))
					throw new IngestFormatError("invalid pack entry size");
				if (size > this.limits.maxObjectBytes) {
					throw new IngestLimitError(
						"object-bytes",
						this.limits.maxObjectBytes,
					);
				}
				entry.size = size;
				this.bits = type;
				this.metadataBytes = 0;
				if (type === OBJ_OFS_DELTA || type === OBJ_REF_DELTA) return false;
				entry.type = WHOLE_TYPES[type];
				if (!entry.type)
					throw new IngestFormatError(`invalid pack entry type ${type}`);
			}
		}
		this.metadataBytes = 0;
		return true;
	}

	private beginInflate(entry: Entry): void {
		if (entry.size > this.limits.maxInflatedBytes - this.inflated) {
			throw new IngestLimitError(
				"inflated-bytes",
				this.limits.maxInflatedBytes,
			);
		}
		const header = entry.type && encodeUtf8(`${entry.type} ${entry.size}\0`);
		const wrapped = header
			? new Uint8Array(header.length + entry.size)
			: undefined;
		if (header && wrapped) wrapped.set(header);
		this.wrapped = wrapped;
		this.inflater = new EntryInflate(entry.size, (chunk, offset) => {
			this.inflated += chunk.length;
			if (this.inflated > this.limits.maxInflatedBytes) {
				throw new IngestLimitError(
					"inflated-bytes",
					this.limits.maxInflatedBytes,
				);
			}
			if (header && wrapped) wrapped.set(chunk, header.length + offset);
		});
	}
}

/** Apply inflated instructions without holding the full delta beside the base and result. */
class DeltaApply {
	private readonly prefix = new Uint8Array(12);
	private prefixBytes = 0;
	private fieldBytes = 0;
	private fields = 0;
	private result?: Uint8Array<ArrayBuffer>;
	private written = 0;
	private insert = 0;
	private copyMask = 0;
	private copyByte = 0;
	private copyOffset = 0;
	private copySize = 0;

	constructor(
		private readonly base: Uint8Array,
		private readonly checkSize: (size: number) => void,
	) {}

	push(bytes: Uint8Array): void {
		let at = 0;
		while (!this.result && at < bytes.length) {
			const byte = bytes[at++] as number;
			this.prefix[this.prefixBytes++] = byte;
			this.fieldBytes++;
			if (this.fieldBytes > 6 || (this.fieldBytes === 6 && byte & 0x80)) {
				throw new IngestFormatError("invalid delta size varint");
			}
			if (!(byte & 0x80)) {
				this.fieldBytes = 0;
				this.fields++;
				if (this.fields === 2) {
					const { baseSize, resultSize } = readDeltaHeader(this.prefix, 0);
					if (baseSize !== this.base.length) {
						throw new IngestFormatError("delta base has the wrong size");
					}
					this.checkSize(resultSize);
					this.result = new Uint8Array(resultSize);
				}
			}
		}
		const result = this.result;
		if (!result) return;
		while (at < bytes.length) {
			if (this.insert > 0) {
				const used = Math.min(bytes.length - at, this.insert);
				result.set(bytes.subarray(at, at + used), this.written);
				this.written += used;
				this.insert -= used;
				at += used;
			} else if (this.copyMask > 0) {
				this.readCopyByte(bytes[at++] as number, result);
			} else {
				const command = bytes[at++] as number;
				if (command & 0x80) {
					this.copyMask = command & 0x7f;
					this.copyByte = 0;
					this.copySize = 0;
					this.copyOffset = 0;
					if (!this.copyMask) this.copy(result);
				} else {
					if (!command || this.written + command > result.length) {
						throw new IngestFormatError("invalid delta insert");
					}
					this.insert = command;
				}
			}
		}
	}

	finish(): Uint8Array<ArrayBuffer> {
		if (
			!this.result ||
			this.copyMask ||
			this.insert ||
			this.written !== this.result.length
		) {
			throw new IngestFormatError("truncated delta or wrong result size");
		}
		return this.result;
	}

	private readCopyByte(byte: number, result: Uint8Array): void {
		while (!(this.copyMask & 1)) {
			this.copyMask >>>= 1;
			this.copyByte++;
		}
		if (this.copyByte < 4) this.copyOffset += byte * 2 ** (8 * this.copyByte);
		else this.copySize += byte * 2 ** (8 * (this.copyByte - 4));
		this.copyMask >>>= 1;
		this.copyByte++;
		if (!this.copyMask) this.copy(result);
	}

	private copy(result: Uint8Array): void {
		const length = this.copySize || 0x10000;
		const end = this.copyOffset + length;
		if (end > this.base.length || this.written + length > result.length) {
			throw new IngestFormatError("delta copy out of range");
		}
		result.set(this.base.subarray(this.copyOffset, end), this.written);
		this.written += length;
	}
}

type RangeRead = NonNullable<GitFsClient["promises"]["getRange"]>;

class DeltaResolver {
	private readonly waitOffsets = new Map<number, Entry[]>();
	private readonly waitOids = new Map<string, Entry[]>();
	private readonly ready: { entry: Entry; source: Entry | string }[] = [];
	private readonly cache = new Map<Entry | string, PackedObject>();
	private cacheBytes = 0;
	private reader?: PackReader;

	constructor(
		private readonly repo: Repo,
		private readonly key: string,
		private readonly read: RangeRead,
		private readonly scanner: PackScanner,
		private readonly limits: IngestLimits,
	) {}

	async resolve(): Promise<void> {
		for (const entry of this.scanner.entries) {
			if (typeof entry.base === "number") {
				this.wait(this.waitOffsets, entry.base, entry);
			} else if (typeof entry.base === "string") {
				this.wait(this.waitOids, entry.base, entry);
			}
		}
		for (const entry of this.scanner.entries) {
			if (entry.oid) this.wake(entry);
		}
		await this.drain();
		for (const oid of this.waitOids.keys()) {
			const object = await this.external(oid);
			if (!object) continue;
			this.schedule(this.waitOids, oid, oid);
			await this.drain();
		}
		if (this.waitOids.size > 0) {
			throw new IngestFormatError(
				`delta base ${this.waitOids.keys().next().value} is missing`,
			);
		}
		if (this.waitOffsets.size > 0) {
			throw new IngestFormatError("OFS_DELTA does not point to an entry");
		}
	}

	private wait<K>(map: Map<K, Entry[]>, key: K, entry: Entry): void {
		const waiting = map.get(key);
		if (waiting) waiting.push(entry);
		else map.set(key, [entry]);
	}

	private schedule<K>(
		map: Map<K, Entry[]>,
		key: K,
		source: Entry | string,
	): void {
		const waiting = map.get(key);
		if (!waiting) return;
		map.delete(key);
		for (const entry of waiting) {
			entry.source = source;
			this.ready.push({ entry, source });
		}
	}

	private wake(entry: Entry): void {
		this.schedule(this.waitOffsets, entry.offset, entry);
		if (entry.oid) this.schedule(this.waitOids, entry.oid, entry);
	}

	private async drain(): Promise<void> {
		// A chain schedules only metadata. No ancestor buffers are held while
		// waiting for a base to resolve or be reloaded from storage.
		for (let task = this.ready.pop(); task; task = this.ready.pop()) {
			const { entry, source } = task;
			entry.depth = (typeof source === "string" ? 0 : source.depth) + 1;
			if (entry.depth > MAX_DELTA_DEPTH)
				throw new IngestFormatError("delta chain is too deep");
			const object = await this.load(entry, true);
			const header = encodeUtf8(`${object.type} ${object.content.length}\0`);
			entry.oid = toHex(
				new Sha1().update(header).update(object.content).digest(),
			);
			this.wake(entry);
		}
	}

	private async load(entry: Entry, account = false): Promise<PackedObject> {
		const hit = this.cached(entry);
		if (hit) return hit;
		const source = entry.source;
		const base =
			typeof source === "string"
				? await this.external(source)
				: source && (await this.load(source));
		if (source && !base)
			throw new IngestFormatError(`delta base ${source} is missing`);
		let object: PackedObject;
		if (base) {
			const delta = new DeltaApply(base.content, (size) => {
				if (size > this.limits.maxObjectBytes) {
					throw new IngestLimitError(
						"object-bytes",
						this.limits.maxObjectBytes,
					);
				}
				if (!account) return;
				this.scanner.inflated += size;
				if (this.scanner.inflated > this.limits.maxInflatedBytes) {
					throw new IngestLimitError(
						"inflated-bytes",
						this.limits.maxInflatedBytes,
					);
				}
			});
			await this.inflate(entry, (bytes) => delta.push(bytes));
			object = { type: base.type, content: delta.finish() };
		} else {
			if (!entry.type)
				throw new IngestFormatError("pack entry has no resolved base");
			const content = new Uint8Array(entry.size);
			await this.inflate(entry, (bytes, offset) => content.set(bytes, offset));
			object = { type: entry.type, content };
		}
		this.remember(entry, object);
		return object;
	}

	private async inflate(
		entry: Entry,
		onData: (data: Uint8Array, offset: number) => void,
	): Promise<void> {
		const inflater = new EntryInflate(entry.size, onData);
		for (let at = entry.start; at < entry.end; ) {
			const end = Math.min(at + RANGE_BYTES, entry.end);
			const bytes = await this.read(this.key, at, end - 1);
			if (!bytes || bytes.length !== end - at)
				throw new IngestFormatError("temporary pack entry vanished");
			if (
				inflater.push(bytes) !== bytes.length ||
				(inflater.ended && end !== entry.end)
			) {
				throw new IngestFormatError("invalid stored zlib entry boundary");
			}
			at = end;
		}
		if (!inflater.ended)
			throw new IngestFormatError("truncated stored pack entry");
	}

	private async external(oid: string): Promise<PackedObject | null> {
		const hit = this.cached(oid);
		if (hit) return hit;
		this.reader ??= new PackReader(this.repo, {
			maxObjectBytes: this.limits.maxObjectBytes,
		});
		try {
			const object = await this.reader.readObject(oid);
			if (object && object.content.length > this.limits.maxObjectBytes) {
				throw new IngestLimitError("object-bytes", this.limits.maxObjectBytes);
			}
			if (object) this.remember(oid, object);
			return object;
		} catch (error) {
			throw this.deltaError(error);
		}
	}

	private deltaError(error: unknown): unknown {
		if (error instanceof ObjectTooLargeError)
			return new IngestLimitError("object-bytes", error.limit);
		if (error instanceof CorruptPackError)
			return new IngestFormatError(error.message, { cause: error });
		return error;
	}

	private cached(key: Entry | string): PackedObject | undefined {
		const hit = this.cache.get(key);
		if (hit) {
			this.cache.delete(key);
			this.cache.set(key, hit);
		}
		return hit;
	}

	private remember(key: Entry | string, object: PackedObject): void {
		const bytes = Math.max(1, object.content.length);
		if (bytes > BASE_CACHE_BYTES) return;
		this.cache.set(key, object);
		this.cacheBytes += bytes;
		for (const [oldest, base] of this.cache) {
			if (this.cacheBytes <= BASE_CACHE_BYTES) break;
			this.cache.delete(oldest);
			this.cacheBytes -= Math.max(1, base.content.length);
		}
	}
}

function isMissing(error: unknown): boolean {
	return (error as { code?: string } | null)?.code === "ENOENT";
}

export async function ingestPack(
	repo: Repo,
	body: ReadableStream<Uint8Array>,
	limits: IngestLimits,
	hooks?: HttpHooks,
): Promise<IngestedPack> {
	const fs = rawFs(repo);
	if (!fs.putStream || !fs.copy || !fs.getRange) {
		throw new TypeError(
			"Pack ingest needs streaming writes, copy, and range reads",
		);
	}
	const putStream = fs.putStream.bind(fs);
	const copy = fs.copy.bind(fs);
	const getRange = fs.getRange.bind(fs);
	const packDir = `${repo.gitdir}/objects/pack`;
	const tempKey = `${repo.gitdir}/incoming/${crypto.randomUUID()}.pack`;
	const scanner = new PackScanner(limits);
	const reader = body
		.pipeThrough(
			new TransformStream<Uint8Array, Uint8Array>({
				async transform(chunk, controller) {
					const headerRemaining = HEADER_BYTES - scanner.headerBytes;
					await scanner.push(chunk);
					// Do not write even a temp object for a valid empty pack.
					if (!scanner.objectCount) return;
					if (headerRemaining > 0) controller.enqueue(scanner.header);
					if (chunk.length > headerRemaining)
						controller.enqueue(chunk.subarray(headerRemaining));
				},
				flush() {
					scanner.finish();
				},
			}),
		)
		.getReader();
	const cleanup: string[] = [];

	async function unlink(key: string): Promise<void> {
		try {
			await fs.unlink(key);
		} catch (error) {
			if (!isMissing(error)) throw error;
		}
	}

	async function exists(key: string): Promise<boolean> {
		try {
			return ((await fs.stat(key)) as Stat).isFile();
		} catch (error) {
			if (isMissing(error)) return false;
			throw error;
		}
	}

	try {
		await runStep(hooks, "stream incoming pack", async () => {
			const first = await reader.read();
			if (first.done) return;
			cleanup.push(tempKey);
			const stream = new ReadableStream<Uint8Array>(
				{
					start(controller) {
						controller.enqueue(first.value);
					},
					async pull(controller) {
						const { value, done } = await reader.read();
						if (done) controller.close();
						else controller.enqueue(value);
					},
					cancel(reason) {
						return reader.cancel(reason);
					},
				},
				{ highWaterMark: 0 },
			);
			const { size } = await putStream(tempKey, stream);
			if (size !== scanner.size)
				throw new Error("Temporary pack write returned the wrong size");
		});

		if (scanner.entries.some((entry) => entry.base !== undefined)) {
			await runStep(hooks, "resolve incoming pack deltas", () =>
				new DeltaResolver(repo, tempKey, getRange, scanner, limits).resolve(),
			);
		}
		const entries: PackIdxEntry[] = [];
		const seen = new Set<string>();
		for (const { oid, crc32, offset } of scanner.entries) {
			if (!oid) throw new IngestFormatError("unresolved pack entry");
			if (seen.has(oid)) continue;
			seen.add(oid);
			entries.push({ oid, crc32, offset });
		}

		const base = `pack-${toHex(scanner.checksum)}`;
		const packKey = `${packDir}/${base}.pack`;
		const idxKey = `${packDir}/${base}.idx`;
		const idx = writePackIdx(entries, scanner.checksum);
		if (scanner.entries.length > 0) {
			await runStep(hooks, "publish incoming pack", async () => {
				const [hasPack, hasIdx] = await Promise.all([
					exists(packKey),
					exists(idxKey),
				]);
				if (!hasPack) {
					cleanup.push(packKey);
					await copy(tempKey, packKey);
				}
				if (!hasIdx) {
					cleanup.push(idxKey);
					await fs.writeFile(idxKey, idx);
				}
				await unlink(tempKey);
				invalidatePackedObjects(repo);
			});
		}
		return {
			base,
			size: scanner.size,
			objectCount: scanner.entries.length,
			oids: [...seen],
			idx,
			entries,
			packKey,
			idxKey,
		};
	} catch (error) {
		for (const key of cleanup.reverse()) {
			try {
				await unlink(key);
			} catch (cleanupError) {
				hooks?.onWarn?.(`Could not clean up ${key}`, cleanupError);
			}
		}
		throw error;
	} finally {
		void reader.cancel().catch(() => {});
		reader.releaseLock();
	}
}
