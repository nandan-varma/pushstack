import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createGitFs, MemoryObjectStore } from "../src/index.js";
import type { Repo } from "../src/ops/types.js";
import {
	OBJ_BLOB,
	OBJ_OFS_DELTA,
	OBJ_REF_DELTA,
	readEntryHeader,
} from "../src/pack-entry.js";
import { readPackIndex } from "../src/pack-index.js";
import { PackReader } from "../src/pack-reader.js";
import { MissingObjectError, streamPack } from "../src/pack-writer.js";
import { bytesOf } from "./support/body.js";
import { scratchGit } from "./support/git-cli.js";

async function fixture(contents: Uint8Array[], delta = true) {
	const { dir, git } = scratchGit();
	const oids = contents.map((content) =>
		git(["hash-object", "-w", "--stdin"], content).toString().trim(),
	);
	const pack = new Uint8Array(
		git(
			[
				"pack-objects",
				"--stdout",
				"--delta-base-offset",
				`--window=${delta ? 10 : 0}`,
			],
			oids.join("\n"),
		),
	);
	const path = join(dir, "source.pack");
	writeFileSync(path, pack);
	git(["index-pack", "--index-version=2", path]);
	const idx = new Uint8Array(readFileSync(join(dir, "source.idx")));
	const store = new MemoryObjectStore();
	const base = `git/objects/pack/pack-${Buffer.from(pack.subarray(-20)).toString("hex")}`;
	await store.put(`${base}.pack`, pack);
	await store.put(`${base}.idx`, idx);
	const ranges = vi.spyOn(store, "getRange");
	const repo: Repo = { fs: createGitFs(store), gitdir: "git", cache: {} };
	const entries = readPackIndex(idx);
	if (!entries) throw new Error("fixture: expected a v2 pack index");
	return { store, ranges, reader: new PackReader(repo), pack, entries, oids };
}

describe("streamPack", () => {
	it("rewrites OFS deltas, adds loose objects, and matches Git's independent index", async () => {
		const original = randomBytes(128 * 1024);
		const updated = Buffer.from(original);
		updated.fill(0, 1050, 1080);
		const source = await fixture([
			original,
			updated,
			Buffer.from("unreachable"),
		]);
		const delta = source.entries.find(
			({ offset }) =>
				readEntryHeader(source.pack, offset).type === OBJ_OFS_DELTA,
		);
		if (!delta) throw new Error("fixture: Git did not write an OFS delta");
		const { dir, git } = scratchGit();
		const content = new TextEncoder().encode("loose object");
		const loose = git(["hash-object", "--stdin"], content).toString().trim();
		const selected = [...source.oids.slice(0, 2), loose];
		const readLoose = vi.fn(async () => ({ type: "blob" as const, content }));
		const { stream, built } = await streamPack(source.reader, selected, {
			readLoose,
		});
		const bytes = await bytesOf(stream);
		const info = await built;
		const checksum = git(["index-pack", "--stdin", "--fix-thin"], bytes)
			.toString()
			.trim()
			.split(/\s+/)
			.at(-1);
		const indexPath = join(dir, "objects", "pack", `pack-${checksum}.idx`);
		git(["verify-pack", "-v", indexPath]);
		const index = readFileSync(indexPath);
		const independentlyIndexed = git(["show-index"], index)
			.toString()
			.trim()
			.split("\n")
			.map((line) => {
				const entry = /^(\d+) ([0-9a-f]{40}) \(([0-9a-f]{8})\)$/.exec(line);
				if (!entry) throw new Error(`Unexpected git show-index line: ${line}`);
				return {
					oid: entry[2],
					offset: Number(entry[1]),
					crc32: Number.parseInt(entry[3] ?? "", 16),
				};
			});
		expect(independentlyIndexed).toEqual(
			[...info.entries].sort((a, b) => a.oid.localeCompare(b.oid)),
		);
		expect(info.entries.map(({ oid }) => oid).sort()).toEqual(selected.sort());
		expect(info.size).toBe(bytes.length);
		expect(Buffer.from(info.checksum).toString("hex")).toBe(checksum);
		expect(readLoose).toHaveBeenCalledExactlyOnceWith(loose);
		const rewritten = info.entries.find(({ oid }) => oid === delta.oid);
		expect(readEntryHeader(bytes, rewritten?.offset ?? 0).type).toBe(
			OBJ_REF_DELTA,
		);

		const onlyDelta = await streamPack(source.reader, [delta.oid]);
		const whole = await bytesOf(onlyDelta.stream);
		expect(readEntryHeader(whole, 12).type).toBe(OBJ_BLOB);
		const singleChecksum = git(["index-pack", "--stdin"], whole)
			.toString()
			.trim()
			.split(/\s+/)
			.at(-1);
		const singleIndex = readFileSync(
			join(dir, "objects", "pack", `pack-${singleChecksum}.idx`),
		);
		expect(readPackIndex(singleIndex)?.map(({ oid }) => oid)).toEqual([
			delta.oid,
		]);
	});

	it("rejects a missing oid both during planning and through readLoose", async () => {
		const { reader } = await fixture([Buffer.from("exists")]);
		const missing = "1".repeat(40);
		await expect(streamPack(reader, [missing])).rejects.toBeInstanceOf(
			MissingObjectError,
		);
		const { stream, built } = await streamPack(reader, [missing], {
			readLoose: async () => null,
		});
		await expect(bytesOf(stream)).rejects.toMatchObject({ oid: missing });
		await expect(built).rejects.toBeInstanceOf(MissingObjectError);
	});

	it("rejects built when the consumer cancels partway through", async () => {
		const { reader, oids } = await fixture(
			[randomBytes(128 * 1024), randomBytes(128 * 1024)],
			false,
		);
		const { stream, built } = await streamPack(reader, oids);
		const consumer = stream.getReader();
		const first = await consumer.read();
		expect(first.done).toBe(false);
		const reason = new Error("consumer disconnected");
		await consumer.cancel(reason);
		await expect(built).rejects.toBe(reason);
	});

	it("copies many large packed blobs in ranges no bigger than 4.5 MiB", async () => {
		const { store, ranges, reader, oids } = await fixture(
			[1, 2, 3, 4].map(() => randomBytes(2 * 1024 * 1024)),
			false,
		);
		const get = vi.spyOn(store, "get");
		const { stream, built } = await streamPack(reader, oids);
		await bytesOf(stream);
		await built;
		expect(get.mock.calls.some(([key]) => key.endsWith(".pack"))).toBe(false);
		expect(ranges.mock.calls.length).toBeGreaterThan(0);
		for (const [, start, end] of ranges.mock.calls) {
			expect(end - start + 1).toBeLessThanOrEqual(4.5 * 1024 * 1024);
		}
	});
});
