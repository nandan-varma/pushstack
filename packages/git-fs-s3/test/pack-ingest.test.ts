import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	closeSync,
	createReadStream,
	mkdtempSync,
	openSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createCachedStore } from "../src/cache.js";
import { crc32 } from "../src/crc32.js";
import {
	concat,
	deflate,
	encodeUtf8,
	fromHex,
	sha1,
} from "../src/edge-utils.js";
import { createGitFs } from "../src/git-fs.js";
import type { Repo } from "../src/ops/types.js";
import {
	encodeEntryHeader,
	OBJ_OFS_DELTA,
	OBJ_REF_DELTA,
	readEntryHeader,
} from "../src/pack-entry.js";
import { type PackIdxEntry, writePackIdx } from "../src/pack-idx-write.js";
import { findPackIndexOffset, readPackIndex } from "../src/pack-index.js";
import {
	IngestFormatError,
	IngestLimitError,
	type IngestLimits,
	ingestPack,
} from "../src/pack-ingest.js";
import { PackReader } from "../src/pack-reader.js";
import { createRetryStore } from "../src/retry.js";
import { Sha1 } from "../src/sha1.js";
import { MemoryObjectStore } from "../src/stores/memory.js";
import {
	R2BindingObjectStore,
	type R2BucketBinding,
} from "../src/stores/r2-binding.js";
import { buildPack } from "./support/packs.js";

const MiB = 1024 * 1024;
const limits: IngestLimits = {
	maxPackBytes: 32 * MiB,
	maxObjects: 100,
	maxObjectBytes: 2 * MiB,
	maxInflatedBytes: 80 * MiB,
};

let root: string;
let pack: Uint8Array;
let basePack: Uint8Array;
let thin: Uint8Array;
let thinBlob: string;
let baseBlob: string;
let index: Uint8Array;
let verifiedOids: string[];

function git(
	args: string[],
	input?: string | Uint8Array,
	output?: number,
): Buffer {
	const result = spawnSync("git", args, {
		input,
		cwd: root,
		env: {
			...process.env,
			HOME: root,
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_CONFIG_NOSYSTEM: "1",
		},
		stdio: ["pipe", output ?? "pipe", "pipe"],
	});
	if (result.status !== 0)
		throw new Error(result.stderr?.toString(), { cause: result.error });
	return result.stdout;
}

function commit(content: Uint8Array, message: string): string {
	writeFileSync(join(root, "file"), content);
	git(["add", "file"]);
	git([
		"-c",
		"user.name=Git Test",
		"-c",
		"user.email=test@example.org",
		"-c",
		"commit.gpgsign=false",
		"commit",
		"-qm",
		message,
	]);
	return git(["rev-parse", "HEAD"]).toString().trim();
}

beforeAll(() => {
	root = mkdtempSync(join(tmpdir(), "git-fs-s3-ingest-"));
	git(["init", "-q", "-b", "main"]);
	const original = randomBytes(64 * 1024);
	const base = commit(original, "base");
	baseBlob = git(["rev-parse", "HEAD:file"]).toString().trim();
	basePack = new Uint8Array(
		git(["pack-objects", "--stdout", "--revs"], `${base}\n`),
	);
	const changed = Buffer.from(original);
	changed.fill(0x42, 8190, 8220);
	const tip = commit(changed, "tip");
	thinBlob = git(["rev-parse", "HEAD:file"]).toString().trim();
	thin = new Uint8Array(
		git(["pack-objects", "--stdout", "--thin", "--revs"], `${tip}\n^${base}\n`),
	);
	pack = new Uint8Array(
		git(
			["pack-objects", "--stdout", "--revs", "--delta-base-offset"],
			`${tip}\n`,
		),
	);

	const fixture = join(root, "reference.pack");
	writeFileSync(fixture, pack);
	git(["index-pack", "--index-version=2", fixture]);
	const indexPath = join(root, "reference.idx");
	index = new Uint8Array(readFileSync(indexPath));
	verifiedOids = git(["verify-pack", "-v", indexPath])
		.toString()
		.split("\n")
		.map((line) => line.match(/^[0-9a-f]{40}(?= )/)?.[0])
		.filter((oid) => oid !== undefined)
		.sort();
});

afterAll(() => {
	if (root) rmSync(root, { recursive: true, force: true });
});

function stream(
	bytes: Uint8Array,
	chunkSize = 64 * 1024,
): ReadableStream<Uint8Array> {
	let offset = 0;
	return new ReadableStream({
		pull(controller) {
			if (offset === bytes.length) controller.close();
			else {
				const chunk = bytes.subarray(offset, offset + chunkSize);
				offset += chunk.length;
				controller.enqueue(chunk);
			}
		},
	});
}

function repository(store = new MemoryObjectStore()): {
	repo: Repo;
	store: MemoryObjectStore;
} {
	return { repo: { fs: createGitFs(store), gitdir: "git" }, store };
}

describe("pack ingest", () => {
	it.each([1, 113, 64 * 1024])(
		"matches native Git's pack index and objects with %i-byte chunks",
		async (chunkSize) => {
			const { repo, store } = repository();
			const ingested = await ingestPack(repo, stream(pack, chunkSize), limits);
			expect(readPackIndex(ingested.idx)).toEqual(readPackIndex(index));
			expect(ingested.idx).toEqual(index);
			expect([...ingested.oids].sort()).toEqual(verifiedOids);
			expect(
				ingested.entries.some(
					({ offset }) => readEntryHeader(pack, offset).type === OBJ_OFS_DELTA,
				),
			).toBe(true);
			expect(await store.get(ingested.packKey)).toEqual(pack);
			expect(await store.get(ingested.idxKey)).toEqual(index);
			expect((await store.list("git/incoming/")).objects).toEqual([]);
		},
	);

	it("resolves a native Git thin pack against a prior pack", async () => {
		const { repo } = repository();
		await ingestPack(repo, stream(basePack), limits);
		const ingested = await ingestPack(repo, stream(thin, 19), limits);
		expect(ingested.oids).toContain(thinBlob);
		expect(ingested.oids).not.toContain(baseBlob);
		expect(
			ingested.entries.some(
				({ offset }) => readEntryHeader(thin, offset).type === OBJ_REF_DELTA,
			),
		).toBe(true);
		expect((await new PackReader(repo).readObject(thinBlob))?.content).toEqual(
			new Uint8Array(git(["cat-file", "blob", thinBlob])),
		);
	});

	it("rejects a missing thin-pack base and cleans up", async () => {
		const { repo, store } = repository();
		const result = ingestPack(repo, stream(thin), limits);
		await expect(result).rejects.toBeInstanceOf(IngestFormatError);
		await expect(result).rejects.toThrow(`delta base ${baseBlob} is missing`);
		expect(store.size).toBe(0);
	});

	it("resolves forward REF_DELTA references and indexes the first copy of duplicate OIDs", async () => {
		const { repo } = repository();
		const base = encodeUtf8("a small base");
		const target = concat(base, encodeUtf8(" and an extension"));
		const oid = await sha1(concat(encodeUtf8(`blob ${base.length}\0`), base));
		const targetOid = await sha1(
			concat(encodeUtf8(`blob ${target.length}\0`), target),
		);
		const pack = await buildPack([
			{ kind: "ref-delta", base, baseOid: oid, content: target },
			{ kind: "whole", type: "blob", content: base },
			{ kind: "whole", type: "blob", content: base },
		]);
		const result = await ingestPack(repo, stream(pack, 1), limits);
		expect(result.objectCount).toBe(3);
		expect(result.oids).toEqual([targetOid, oid]);
		expect(readPackIndex(result.idx)).toHaveLength(2);
		const wholeEntryBytes = 1 + (await deflate(base)).length;
		expect(result.entries.map((entry) => entry.offset)).toEqual([
			12,
			pack.length - 20 - 2 * wholeEntryBytes,
		]);
	});

	it("rejects a delta copy command with a missing operand", async () => {
		const { repo, store } = repository();
		const base = new Uint8Array(65536);
		const whole = await buildPack([
			{ kind: "whole", type: "blob", content: base },
		]);
		const header = whole.slice(0, 12);
		new DataView(header.buffer).setUint32(8, 2);
		const oid = await sha1(concat(encodeUtf8("blob 65536\0"), base));
		// Both sizes are 64 KiB; the copy opcode requires one offset byte.
		const delta = new Uint8Array([0x80, 0x80, 0x04, 0x80, 0x80, 0x04, 0x81]);
		const data = concat(
			header,
			whole.subarray(12, -20),
			encodeEntryHeader(OBJ_REF_DELTA, delta.length),
			fromHex(oid),
			await deflate(delta),
		);
		const malformed = concat(data, new Sha1().update(data).digest());
		const result = ingestPack(repo, stream(malformed, 17), limits);
		await expect(result).rejects.toBeInstanceOf(IngestFormatError);
		await expect(result).rejects.toThrow("truncated delta");
		expect(store.size).toBe(0);
	});

	it("applies delta instructions split across inflate buffers", async () => {
		const { repo } = repository();
		const base = new Uint8Array(65536).fill(42);
		const content = concat(base, randomBytes(200 * 1024));
		const baseOid = await sha1(concat(encodeUtf8("blob 65536\0"), base));
		const oid = await sha1(
			concat(encodeUtf8(`blob ${content.length}\0`), content),
		);
		const pack = await buildPack([
			{ kind: "whole", type: "blob", content: base },
			{ kind: "ref-delta", base, baseOid, content },
		]);
		const ingested = await ingestPack(repo, stream(pack, 1021), limits);
		expect(ingested.oids).toEqual([baseOid, oid]);
	});
	it("rejects a chain of more than 64 deltas", async () => {
		const { repo, store } = repository();
		let base = encodeUtf8("initial base");
		const entries: Parameters<typeof buildPack>[0] = [
			{ kind: "whole", type: "blob", content: base },
		];
		for (let depth = 0; depth < 65; depth++) {
			const baseOid = await sha1(
				concat(encodeUtf8(`blob ${base.length}\0`), base),
			);
			const content = concat(base, encodeUtf8("x"));
			entries.push({ kind: "ref-delta", base, baseOid, content });
			base = content;
		}
		const result = ingestPack(
			repo,
			stream(await buildPack(entries), 1009),
			limits,
		);
		await expect(result).rejects.toBeInstanceOf(IngestFormatError);
		await expect(result).rejects.toThrow("delta chain is too deep");
		expect(store.size).toBe(0);
	});

	it("accepts an empty pack without writing to the store", async () => {
		const { repo, store } = repository();
		const write = vi.spyOn(store, "putStream");
		const empty = await buildPack([]);
		const result = await ingestPack(repo, stream(empty, 1), limits);
		expect(result.objectCount).toBe(0);
		expect(result.oids).toEqual([]);
		expect(write).not.toHaveBeenCalled();
		expect(store.size).toBe(0);
	});

	it("re-ingests idempotently without overwriting the published pack or index", async () => {
		const { repo, store } = repository();
		const first = await ingestPack(repo, stream(pack), limits);
		const copy = vi.spyOn(store, "copy");
		const put = vi.spyOn(store, "put");
		const second = await ingestPack(repo, stream(pack, 211), limits);
		expect(second).toEqual(first);
		expect(copy).not.toHaveBeenCalled();
		expect(put).not.toHaveBeenCalled();
		expect(store.size).toBe(2);
	});

	it("removes both final keys if writing the index fails after landing", async () => {
		const { repo, store } = repository();
		const put = store.put.bind(store);
		vi.spyOn(store, "put").mockImplementation(async (key, bytes) => {
			await put(key, bytes);
			throw new Error("write failed");
		});
		await expect(ingestPack(repo, stream(pack), limits)).rejects.toThrow(
			"write failed",
		);
		expect(store.size).toBe(0);
	});

	it.each([
		["truncated", () => pack.subarray(0, pack.length - 30), /truncated|zlib/],
		[
			"wrong trailer",
			() =>
				concat(
					pack.subarray(0, pack.length - 1),
					new Uint8Array([(pack[pack.length - 1] as number) ^ 0xff]),
				),
			/checksum/,
		],
		[
			"bad entry type",
			() => {
				const bytes = pack.slice();
				bytes[12] = (bytes[12] as number) & 0x8f;
				return bytes;
			},
			/entry type/,
		],
		[
			"corrupt zlib",
			() => {
				const bytes = pack.slice();
				const offset = 12 + readEntryHeader(bytes, 12).length;
				bytes[offset] = 0;
				return bytes;
			},
			/invalid zlib/,
		],
		["trailing data", () => concat(pack, new Uint8Array([0])), /trailing/],
	] as const)(
		"rejects %s and leaves no temporary or published keys",
		async (_, bytes, message) => {
			const { repo, store } = repository();
			const result = ingestPack(repo, stream(bytes(), 93), limits);
			await expect(result).rejects.toBeInstanceOf(IngestFormatError);
			await expect(result).rejects.toThrow(message);
			expect(store.size).toBe(0);
		},
	);

	it.each([
		["maxPackBytes", "pack-bytes", 100],
		["maxObjects", "objects", 1],
		["maxObjectBytes", "object-bytes", 1000],
		["maxInflatedBytes", "inflated-bytes", 1000],
	] as const)(
		"enforces %s and leaves no temporary or published keys",
		async (limit, kind, value) => {
			const { repo, store } = repository();
			const result = ingestPack(repo, stream(pack, 113), {
				...limits,
				[limit]: value,
			});
			await expect(result).rejects.toBeInstanceOf(IngestLimitError);
			await expect(result).rejects.toMatchObject({ kind, limit: value });
			expect(store.size).toBe(0);
		},
	);

	it("checks the reconstructed object limit before applying a delta", async () => {
		const { repo } = repository();
		const base = encodeUtf8("base".repeat(32));
		const content = concat(base, encodeUtf8("longer target"));
		const baseOid = await sha1(
			concat(encodeUtf8(`blob ${base.length}\0`), base),
		);
		const pack = await buildPack([
			{ kind: "whole", type: "blob", content: base },
			{ kind: "ref-delta", base, baseOid, content },
		]);
		const deltaOffset =
			12 + readEntryHeader(pack, 12).length + (await deflate(base)).length;
		const deltaSize = readEntryHeader(pack, deltaOffset).size;
		expect(deltaSize).toBeLessThan(content.length);
		const result = ingestPack(repo, stream(pack), {
			...limits,
			maxObjectBytes: content.length - 1,
		});
		await expect(result).rejects.toMatchObject({ kind: "object-bytes" });
	});

	it("streams a 30 MiB incompressible git pack in four R2 upload parts", async () => {
		const oids = Array.from({ length: 30 }, () =>
			git(["hash-object", "-w", "--stdin"], randomBytes(MiB)).toString().trim(),
		);
		const path = join(root, "large.pack");
		const fd = openSync(path, "w");
		try {
			git(
				["pack-objects", "--stdout", "--window=0"],
				`${oids.join("\n")}\n`,
				fd,
			);
		} finally {
			closeSync(fd);
		}
		const size = statSync(path).size;
		const sizes = new Map<string, number>();
		const partSizes: number[] = [];
		const bucket: R2BucketBinding = {
			async createMultipartUpload(key) {
				return {
					async uploadPart(partNumber, value) {
						partSizes.push(value.length);
						return { partNumber, etag: String(partNumber) };
					},
					async complete(parts) {
						expect(parts.map((part) => part.partNumber)).toEqual([1, 2, 3, 4]);
						sizes.set(
							key,
							partSizes.reduce((total, length) => total + length, 0),
						);
					},
					async abort() {
						throw new Error("unexpected abort");
					},
				};
			},
			async put(key, value) {
				if (value instanceof Uint8Array) {
					expect(value.length).toBeLessThanOrEqual(9 * MiB);
					sizes.set(key, value.length);
				} else {
					expect(value).toBeInstanceOf(ReadableStream);
					let copied = 0;
					const reader = (value as ReadableStream<Uint8Array>).getReader();
					for (;;) {
						const chunk = await reader.read();
						if (chunk.done) break;
						copied += chunk.value.length;
					}
					sizes.set(key, copied);
				}
			},
			async get(key) {
				const size = sizes.get(key);
				if (size === undefined) return null;
				return {
					size,
					body: Readable.toWeb(
						createReadStream(path),
					) as ReadableStream<Uint8Array>,
					async arrayBuffer() {
						throw new Error("attempt to read whole pack");
					},
				};
			},
			async delete(key) {
				for (const name of typeof key === "string" ? [key] : key)
					sizes.delete(name);
			},
			async head(key) {
				const size = sizes.get(key);
				return size === undefined ? null : { size };
			},
			async list() {
				return { objects: [], truncated: false };
			},
		};
		const body = Readable.toWeb(
			createReadStream(path),
		) as ReadableStream<Uint8Array>;
		const repo = {
			fs: createGitFs(new R2BindingObjectStore(bucket)),
			gitdir: "git",
		};
		const result = await ingestPack(repo, body, limits);
		expect([...result.oids].sort()).toEqual(oids.sort());
		expect(result.size).toBe(size);
		expect(partSizes).toEqual([8 * MiB, 8 * MiB, 8 * MiB, size - 24 * MiB]);
		expect([...sizes.keys()].sort()).toEqual([result.idxKey, result.packKey]);
		expect(sizes.get(result.packKey)).toBe(size);
	}, 30_000);
});

describe("pack primitives", () => {
	it("incrementally hashes block boundaries and subarray inputs like Web Crypto", async () => {
		const sample = new Uint8Array(randomBytes(4099));
		for (const length of [0, 1, 55, 56, 63, 64, 65, 4096]) {
			const bytes = sample.subarray(1, 1 + length);
			const expected = new Uint8Array(
				await crypto.subtle.digest("SHA-1", bytes),
			);
			for (const step of [1, 63, 64, 256]) {
				const hash = new Sha1();
				for (let offset = 0; offset < length; offset += step) {
					hash.update(bytes.subarray(offset, Math.min(length, offset + step)));
				}
				expect(hash.digest()).toEqual(expected);
				expect(hash.digest()).toEqual(expected);
			}
		}
	});

	it("computes CRC-32 with the previous finalized value", () => {
		expect(crc32(new Uint8Array())).toBe(0);
		expect(crc32(encodeUtf8("123456789"))).toBe(0xcbf43926);
		expect(crc32(encodeUtf8("456789"), crc32(encodeUtf8("123")))).toBe(
			0xcbf43926,
		);
	});

	it("writes sorted names and fanout, and rejects offsets above the 31 bit limit", () => {
		const entries = [
			{ oid: "ff".repeat(20), offset: 0x7fffffff, crc32: 0xfedcba98 },
			{ oid: "00".repeat(20), offset: 12, crc32: 0x12345678 },
			{ oid: `00${"ff".repeat(19)}`, offset: 19, crc32: 0 },
		] satisfies [PackIdxEntry, PackIdxEntry, PackIdxEntry];
		const idx = writePackIdx(entries, new Uint8Array(20));
		expect(readPackIndex(idx)).toEqual(
			[entries[1], entries[2], entries[0]].map(({ oid, offset }) => ({
				oid,
				offset,
			})),
		);
		for (const { oid, offset } of entries)
			expect(findPackIndexOffset(idx, oid)).toBe(offset);
		expect(findPackIndexOffset(idx, "ab".repeat(20))).toBeNull();
		expect(() =>
			writePackIdx([{ ...entries[0], offset: 0x80000000 }], new Uint8Array(20)),
		).toThrow(RangeError);
	});
});

describe("memory getStream", () => {
	it("opens full and inclusive-range streams, and reports absence", async () => {
		const store = new MemoryObjectStore();
		const fs = createGitFs(store, { prefix: "bucket" });
		assert(fs.promises.putStream && fs.promises.getStream);
		await fs.promises.putStream("data", stream(encodeUtf8("abcdef"), 2));
		const full = await fs.promises.getStream("data");
		expect(await new Response(full).text()).toBe("abcdef");
		const range = await fs.promises.getStream("data", { start: 1, end: 3 });
		expect(await new Response(range).text()).toBe("bcd");
		expect(await fs.promises.getStream("absent")).toBeNull();
	});

	it("delivers 40 MiB without reading or creating a whole-object copy", async () => {
		const store = new MemoryObjectStore();
		const chunk = new Uint8Array(MiB);
		let remaining = 40;
		await store.putStream(
			"large",
			new ReadableStream({
				pull(controller) {
					if (remaining-- > 0) controller.enqueue(chunk);
					else controller.close();
				},
			}),
		);
		const get = vi.spyOn(store, "get");
		const getRange = vi.spyOn(store, "getRange");
		const body = await store.getStream("large");
		assert(body);
		const reader = body.getReader();
		let total = 0;
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			expect(value.length).toBeLessThanOrEqual(64 * 1024);
			total += value.length;
		}
		expect(total).toBe(40 * MiB);
		expect(get).not.toHaveBeenCalled();
		expect(getRange).not.toHaveBeenCalled();
	});
});

describe("stream store wrappers", () => {
	it("forwards streams and copies through the cache and retry wrappers with the fs prefix", async () => {
		const store = new MemoryObjectStore();
		await store.put("bucket/destination", encodeUtf8("old"));
		const wrapped = createCachedStore(createRetryStore(store), {
			cacheLists: true,
		});
		const { promises } = createGitFs(wrapped, { prefix: "bucket" });
		assert(
			promises.putStream &&
				promises.getStream &&
				promises.copy &&
				promises.getRange,
		);

		expect(await promises.readFile("destination", "utf8")).toBe("old");
		expect(await promises.getRange("destination", 0, 1)).toEqual(
			encodeUtf8("ol"),
		);
		await promises.putStream("destination", stream(encodeUtf8("intermediate")));
		expect(await promises.readFile("destination", "utf8")).toBe("intermediate");
		await promises.putStream("source", stream(encodeUtf8("new")));
		await promises.copy("source", "destination");
		expect(await promises.getRange("destination", 0, 1)).toEqual(
			encodeUtf8("ne"),
		);
		expect(await promises.readFile("destination", "utf8")).toBe("new");

		const opens = vi.spyOn(store, "getStream");
		// Make a new wrapper to bind the spy rather than the original method.
		const cached = createCachedStore(createRetryStore(store));
		assert(cached.getStream);
		expect(
			await new Response(await cached.getStream("bucket/destination")).text(),
		).toBe("new");
		expect(
			await new Response(await cached.getStream("bucket/destination")).text(),
		).toBe("new");
		expect(opens).toHaveBeenCalledTimes(2);
	});

	it("retries getStream opening once, but never retries consuming a failed putStream", async () => {
		const store = new MemoryObjectStore();
		await store.put("object", encodeUtf8("data"));
		const open = vi
			.spyOn(store, "getStream")
			.mockRejectedValueOnce(new TypeError("open failed"));
		const put = vi
			.spyOn(store, "putStream")
			.mockRejectedValueOnce(new TypeError("write failed"));
		const wrapped = createRetryStore(store, {
			retries: 1,
			initialDelayMs: 0,
			jitter: 0,
		});
		assert(wrapped.getStream && wrapped.putStream);
		expect(await new Response(await wrapped.getStream("object")).text()).toBe(
			"data",
		);
		expect(open).toHaveBeenCalledTimes(2);
		await expect(
			wrapped.putStream("object", stream(encodeUtf8("updated"))),
		).rejects.toThrow("write failed");
		expect(put).toHaveBeenCalledTimes(1);
	});
});
