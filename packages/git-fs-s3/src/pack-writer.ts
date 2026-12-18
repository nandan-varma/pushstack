/**
 * Building a packfile as a stream out of entries already stored in packs, so a
 * clone or a repack costs a few MiB of memory however large the repository is.
 *
 * Stored entries are copied byte for byte (already compressed, deltas
 * included). An `OFS_DELTA` entry is rewritten as `REF_DELTA` because offsets
 * do not survive the move into a new pack; a delta whose base is not among the
 * requested objects is written whole instead, so the pack is always
 * self-contained. The object count the pack header needs is therefore known
 * before any entry is read.
 *
 * Edge-compatible: Web Streams and `Uint8Array` only.
 */
import git from "isomorphic-git";
import { crc32 } from "./crc32.js";
import { concat, fromHex, toHex } from "./edge-utils.js";
import { isNotFoundError } from "./git-errors.js";
import type { Repo } from "./ops/types.js";
import {
	encodeEntryHeader,
	OBJ_OFS_DELTA,
	OBJ_REF_DELTA,
	OID_BYTES,
	readEntryHeader,
	readOfsDeltaOffset,
} from "./pack-entry.js";
import { readPackIndex } from "./pack-index.js";
import {
	entryEnd,
	type PackedObject,
	type PackInfo,
	type PackReader,
} from "./pack-reader.js";
import { encodePackEntry, hashGitObject } from "./pack-write.js";
import { Sha1 } from "./sha1.js";

/** Where one entry landed in a built pack, for writing its `.idx`. */
export interface BuiltPackEntry {
	oid: string;
	offset: number;
	crc32: number;
}

export interface BuiltPack {
	/** SHA-1 of every byte before it: the pack's trailer. */
	checksum: Uint8Array;
	entries: BuiltPackEntry[];
	/** Total bytes, trailer included. */
	size: number;
}

export class MissingObjectError extends Error {
	constructor(readonly oid: string) {
		super(`object ${oid} is not stored`);
		this.name = "MissingObjectError";
	}
}

/**
 * Reads an object that is in no pack (a loose object) through isomorphic-git,
 * for {@link PackStreamOptions.readLoose}; null when it is absent.
 */
export function looseReader(repo: Repo) {
	return async (oid: string): Promise<PackedObject | null> => {
		try {
			const { type, object } = await git.readObject({
				...repo,
				oid,
				format: "content",
			});
			return {
				type: type as PackedObject["type"],
				content: new Uint8Array(object as Uint8Array),
			};
		} catch (error) {
			if (isNotFoundError(error)) return null;
			throw error;
		}
	};
}

export interface PackStreamOptions {
	/**
	 * Read an object that is in no pack (a loose object). Without it such an
	 * oid is a {@link MissingObjectError}.
	 */
	readLoose?: (oid: string) => Promise<PackedObject | null>;
}

/** Output is flushed in chunks of about this size. */
const OUTPUT_CHUNK_BYTES = 64 * 1024;
/** Gap between two entries that one read still spans. */
const SPAN_GAP_BYTES = 64 * 1024;
/** The most one read fetches for entries that share it. */
const SPAN_MAX_BYTES = 4 * 1024 * 1024;

interface Span {
	pack: PackInfo;
	start: number;
	end: number;
	entries: Array<{ oid: string; offset: number; end: number }>;
}

interface Plan {
	spans: Span[];
	loose: string[];
	count: number;
	/** Pack chosen to supply each packed oid. */
	chosen: Map<string, PackInfo>;
}

async function plan(
	reader: PackReader,
	oids: readonly string[],
	options: PackStreamOptions,
): Promise<Plan> {
	const byPack = new Map<PackInfo, Array<{ oid: string; offset: number }>>();
	const loose: string[] = [];
	const chosen = new Map<string, PackInfo>();
	const seen = new Set<string>();
	for (const oid of oids) {
		if (seen.has(oid)) continue;
		seen.add(oid);
		const located = await reader.locate(oid);
		if (!located) {
			if (!options.readLoose) throw new MissingObjectError(oid);
			loose.push(oid);
			continue;
		}
		chosen.set(oid, located.pack);
		const list = byPack.get(located.pack) ?? [];
		list.push({ oid, offset: located.offset });
		byPack.set(located.pack, list);
	}
	const spans: Span[] = [];
	for (const [pack, entries] of byPack) {
		entries.sort((a, b) => a.offset - b.offset);
		let current: Span | null = null;
		for (const { oid, offset } of entries) {
			const end = entryEnd(pack, offset);
			if (
				current &&
				offset - current.end <= SPAN_GAP_BYTES &&
				end - current.start <= SPAN_MAX_BYTES
			) {
				current.entries.push({ oid, offset, end });
				current.end = Math.max(current.end, end);
			} else {
				current = { pack, start: offset, end, entries: [{ oid, offset, end }] };
				spans.push(current);
			}
		}
	}
	return { spans, loose, count: seen.size, chosen };
}

/**
 * A pack of exactly `oids`, as a stream. `built` settles with the entry table
 * and checksum once the stream has been fully read, and rejects if it fails.
 * Pull-driven: a slow consumer slows the reads, so memory stays at a couple of
 * spans however large the pack is.
 */
export async function streamPack(
	reader: PackReader,
	oids: readonly string[],
	options: PackStreamOptions = {},
): Promise<{
	stream: ReadableStream<Uint8Array<ArrayBuffer>>;
	built: Promise<BuiltPack>;
}> {
	const { spans, loose, count, chosen } = await plan(reader, oids, options);
	const selected = new Set(oids);
	// A stored delta is copied only when its base is supplied by the same pack:
	// the same oid can sit in two packs encoded against each other, and mixing
	// copies from different packs would turn those valid entries into a cycle.
	const samePack = (pack: PackInfo, baseOid: string) =>
		chosen.get(baseOid) === pack;
	const oidAtOffset = new Map<string, Map<number, string>>();
	const baseOidAt = (pack: PackInfo, offset: number): string | undefined => {
		let map = oidAtOffset.get(pack.base);
		if (!map) {
			map = new Map(
				(readPackIndex(pack.idx) ?? []).map((entry) => [
					entry.offset,
					entry.oid,
				]),
			);
			oidAtOffset.set(pack.base, map);
		}
		return map.get(offset);
	};

	const sha = new Sha1();
	const records: BuiltPackEntry[] = [];
	let position = 0;
	let settle: { resolve(value: BuiltPack): void; reject(error: unknown): void };
	const built = new Promise<BuiltPack>((resolve, reject) => {
		settle = { resolve, reject };
	});
	built.catch(() => {});

	const output: Uint8Array[] = [];
	let buffered = 0;
	const emit = (bytes: Uint8Array) => {
		sha.update(bytes);
		output.push(bytes);
		buffered += bytes.length;
		position += bytes.length;
	};
	const flush = (): Uint8Array<ArrayBuffer> | null => {
		if (buffered === 0) return null;
		const chunk = concat(...output);
		output.length = 0;
		buffered = 0;
		return chunk;
	};

	const whole = async (oid: string, loadedFrom?: PackedObject | null) => {
		const object = loadedFrom ?? (await reader.readObject(oid));
		if (!object) throw new MissingObjectError(oid);
		if ((await hashGitObject(object.type, object.content)) !== oid) {
			throw new Error(`object ${oid} failed SHA-1 verification`);
		}
		return encodePackEntry(object);
	};
	const record = (oid: string, bytes: Uint8Array) => {
		records.push({ oid, offset: position, crc32: crc32(bytes) });
		emit(bytes);
	};

	async function* produce(): AsyncGenerator<Uint8Array<ArrayBuffer>> {
		const header = new Uint8Array(12);
		header.set([0x50, 0x41, 0x43, 0x4b], 0);
		const view = new DataView(header.buffer);
		view.setUint32(4, 2);
		view.setUint32(8, count);
		emit(header);

		const fetchSpan = (span: Span) =>
			reader.readRange(span.pack, span.start, span.end);
		let next: Promise<Uint8Array> | null = spans[0]
			? fetchSpan(spans[0])
			: null;
		for (let i = 0; i < spans.length; i++) {
			const span = spans[i] as Span;
			const window = (await next) as Uint8Array;
			next = spans[i + 1] ? fetchSpan(spans[i + 1] as Span) : null;
			for (const entry of span.entries) {
				const bytes = window.subarray(
					entry.offset - span.start,
					entry.end - span.start,
				);
				const head = readEntryHeader(bytes, 0);
				if (head.type === OBJ_REF_DELTA) {
					const baseOid = toHex(
						bytes.subarray(head.length, head.length + OID_BYTES),
					);
					record(
						entry.oid,
						selected.has(baseOid) && samePack(span.pack, baseOid)
							? bytes
							: await whole(entry.oid),
					);
				} else if (head.type === OBJ_OFS_DELTA) {
					const ofs = readOfsDeltaOffset(bytes, head.length);
					const baseOid = baseOidAt(span.pack, entry.offset - ofs.distance);
					record(
						entry.oid,
						baseOid !== undefined &&
							selected.has(baseOid) &&
							samePack(span.pack, baseOid)
							? concat(
									encodeEntryHeader(OBJ_REF_DELTA, head.size),
									fromHex(baseOid),
									bytes.subarray(head.length + ofs.length),
								)
							: await whole(entry.oid),
					);
				} else {
					record(entry.oid, bytes);
				}
				if (buffered >= OUTPUT_CHUNK_BYTES) {
					const chunk = flush();
					if (chunk) yield chunk;
				}
			}
		}
		for (const oid of loose) {
			const object = await options.readLoose?.(oid);
			if (!object) throw new MissingObjectError(oid);
			record(oid, await whole(oid, object));
			if (buffered >= OUTPUT_CHUNK_BYTES) {
				const chunk = flush();
				if (chunk) yield chunk;
			}
		}
		const checksum = sha.digest();
		position += checksum.length;
		output.push(checksum);
		buffered += checksum.length;
		const last = flush();
		if (last) yield last;
		settle.resolve({ checksum, entries: records, size: position });
	}

	const iterator = produce();
	const stream = new ReadableStream<Uint8Array<ArrayBuffer>>({
		async pull(controller) {
			try {
				const { done, value } = await iterator.next();
				if (done) controller.close();
				else controller.enqueue(value);
			} catch (error) {
				settle.reject(error);
				controller.error(error);
			}
		},
		async cancel(reason) {
			settle.reject(reason ?? new Error("pack stream cancelled"));
			await iterator.return(undefined);
		},
	});
	return { stream, built };
}
