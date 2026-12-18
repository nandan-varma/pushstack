import { describe, expect, it } from "vitest";
import { encodeUtf8 } from "../src/edge-utils.js";
import { createGitFs } from "../src/git-fs.js";
import { DEFAULT_INGEST_LIMITS } from "../src/http/receive-pack.js";
import { getObjectTypes } from "../src/object-size.js";
import type { Repo } from "../src/ops/types.js";
import { ingestPack } from "../src/pack-ingest.js";
import { PackReader } from "../src/pack-reader.js";
import { hashGitObject, packBaseName, storePack } from "../src/pack-write.js";
import { streamPack } from "../src/pack-writer.js";
import { MemoryObjectStore } from "../src/stores/memory.js";
import { buildPack } from "./support/packs.js";

function stream(bytes: Uint8Array): ReadableStream<Uint8Array> {
	let sent = false;
	return new ReadableStream({
		pull(controller) {
			if (sent) controller.close();
			else {
				sent = true;
				controller.enqueue(bytes);
			}
		},
	});
}

describe("objects stored in more than one pack", () => {
	/**
	 * A thin push re-sends objects an earlier push already stored, and Git
	 * encodes each re-sent copy as a delta against the other copy's oid. Every
	 * pack then holds copies that delta against each other, so locating a
	 * base by oid must not resolve it through the entry being resolved.
	 */
	it("reads and types objects whose copies in two packs delta against each other", async () => {
		const store = new MemoryObjectStore();
		const repo: Repo = { fs: createGitFs(store), gitdir: "git" };
		const first = encodeUtf8(
			"first object, stored whole in the older pack\n".repeat(4),
		);
		const second = encodeUtf8(
			"second object, also whole in the older pack\n".repeat(4),
		);
		const firstOid = await hashGitObject("blob", first);
		const secondOid = await hashGitObject("blob", second);

		// The re-sent pack: each copy is a delta against the other's oid.
		const resent = await buildPack([
			{ kind: "ref-delta", content: first, base: second, baseOid: secondOid },
			{ kind: "ref-delta", content: second, base: first, baseOid: firstOid },
		]);
		const resentName = packBaseName(resent);

		// The older pack holds both objects whole; pick padding so it sorts
		// after the re-sent pack and readers meet the re-sent copies first.
		let older: Uint8Array | undefined;
		for (let pad = 0; pad < 512 && !older; pad++) {
			const candidate = await buildPack([
				{ kind: "whole", type: "blob", content: first },
				{ kind: "whole", type: "blob", content: second },
				{
					kind: "whole",
					type: "blob",
					content: encodeUtf8(`padding ${pad}\n`),
				},
			]);
			if (packBaseName(candidate) > resentName) older = candidate;
		}
		if (!older) throw new Error("no older pack with a later name");

		await storePack(repo, older);
		await ingestPack(repo, stream(resent), DEFAULT_INGEST_LIMITS);

		const reader = new PackReader(repo);
		expect((await reader.readObject(firstOid))?.content).toEqual(first);
		expect((await reader.readObject(secondOid))?.content).toEqual(second);
		const batch = await reader.readObjects([firstOid, secondOid]);
		expect(batch.get(firstOid)?.content).toEqual(first);
		expect(batch.get(secondOid)?.content).toEqual(second);

		const types = await getObjectTypes(repo, [firstOid, secondOid]);
		expect(types.get(firstOid)).toBe("blob");
		expect(types.get(secondOid)).toBe("blob");
	});
	it("tries the other stored copy of a delta base when the first copy loops back", async () => {
		const store = new MemoryObjectStore();
		const repo: Repo = { fs: createGitFs(store), gitdir: "git" };
		const first = encodeUtf8(
			"first object, stored in the self-contained pack\n".repeat(4),
		);
		const second = encodeUtf8(
			"second object, stored too, and also re-sent thin\n".repeat(4),
		);
		const firstOid = await hashGitObject("blob", first);
		const secondOid = await hashGitObject("blob", second);

		// A later re-sent copy of `second` as a delta against `first`, which only
		// the older self-contained pack stores. It sorts first so readers meet it
		// while looking for a base.
		const resent = await buildPack([
			{ kind: "ref-delta", content: second, base: first, baseOid: firstOid },
		]);
		const resentName = packBaseName(resent);

		// Self-contained pack: `second` whole, `first` a delta against it.
		let older: Uint8Array | undefined;
		for (let pad = 0; pad < 512 && !older; pad++) {
			const candidate = await buildPack([
				{ kind: "whole", type: "blob", content: second },
				{ kind: "ref-delta", content: first, base: second, baseOid: secondOid },
				{
					kind: "whole",
					type: "blob",
					content: encodeUtf8(`padding ${pad}\n`),
				},
			]);
			if (packBaseName(candidate) > resentName) older = candidate;
		}
		if (!older) throw new Error("no older pack with a later name");

		await storePack(repo, older);
		await ingestPack(repo, stream(resent), DEFAULT_INGEST_LIMITS);

		const reader = new PackReader(repo);
		expect((await reader.readObject(firstOid))?.content).toEqual(first);
		expect((await reader.readObject(secondOid))?.content).toEqual(second);
		const batch = await reader.readObjects([firstOid, secondOid]);
		expect(batch.get(firstOid)?.content).toEqual(first);
		expect(batch.get(secondOid)?.content).toEqual(second);
		const types = await getObjectTypes(repo, [firstOid, secondOid]);
		expect(types.get(firstOid)).toBe("blob");
		expect(types.get(secondOid)).toBe("blob");
	});
	it("streams copies from two packs without creating a delta cycle", async () => {
		const store = new MemoryObjectStore();
		const repo: Repo = { fs: createGitFs(store), gitdir: "git" };
		const first = encodeUtf8(
			"first object, stored in the self-contained pack\n".repeat(4),
		);
		const second = encodeUtf8(
			"second object, re-sent thin against it, lots of shared lines here\n".repeat(
				4,
			),
		);
		const firstOid = await hashGitObject("blob", first);
		const secondOid = await hashGitObject("blob", second);
		const resent = await buildPack([
			{ kind: "ref-delta", content: second, base: first, baseOid: firstOid },
		]);
		const resentName = packBaseName(resent);
		let older: Uint8Array | undefined;
		for (let pad = 0; pad < 512 && !older; pad++) {
			const candidate = await buildPack([
				{ kind: "whole", type: "blob", content: second },
				{ kind: "ref-delta", content: first, base: second, baseOid: secondOid },
				{
					kind: "whole",
					type: "blob",
					content: encodeUtf8(`padding ${pad}\n`),
				},
			]);
			if (packBaseName(candidate) > resentName) older = candidate;
		}
		if (!older) throw new Error("no older pack with a later name");
		await storePack(repo, older);
		await ingestPack(repo, stream(resent), DEFAULT_INGEST_LIMITS);

		const { stream: pack, built } = await streamPack(new PackReader(repo), [
			firstOid,
			secondOid,
		]);
		const chunks: Uint8Array[] = [];
		for await (const chunk of pack as unknown as AsyncIterable<Uint8Array>)
			chunks.push(chunk);
		const done = await built;
		const out = new Uint8Array(done.size);
		let at = 0;
		for (const chunk of chunks) {
			out.set(chunk, at);
			at += chunk.length;
		}

		const freshStore = new MemoryObjectStore();
		const freshRepo: Repo = { fs: createGitFs(freshStore), gitdir: "git" };
		const ingested = await ingestPack(
			freshRepo,
			stream(out),
			DEFAULT_INGEST_LIMITS,
		);
		expect(new Set(ingested.oids)).toEqual(new Set([firstOid, secondOid]));
	});
});
