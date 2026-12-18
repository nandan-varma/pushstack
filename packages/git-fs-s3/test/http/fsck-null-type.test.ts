import git from "isomorphic-git";
import { describe, expect, it, vi } from "vitest";
import { findInvalidTree } from "../../src/http/fsck.js";
import { createGitFs, MemoryObjectStore } from "../../src/index.js";
import type { Repo } from "../../src/ops/index.js";
import { storePack } from "../../src/pack-write.js";

// `unknownTypes` makes every header answer null (a deep delta chain, say). The
// real header reader runs otherwise, so the in-memory pack is what supplies types.
const mode = vi.hoisted(() => ({ unknownTypes: false }));
vi.mock("../../src/object-size.js", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("../../src/object-size.js")>();
	return {
		...actual,
		getObjectTypes: async (repo: Repo, oids: readonly string[]) => {
			if (!mode.unknownTypes) return actual.getObjectTypes(repo, oids);
			return new Map(oids.map((oid) => [oid, null]));
		},
	};
});

function makeRepo(): Repo {
	return {
		fs: createGitFs(new MemoryObjectStore()),
		gitdir: "git",
		cache: {},
	};
}

const hex = (oid: string) =>
	Uint8Array.from(oid.match(/../g) ?? [], (byte) => Number.parseInt(byte, 16));

describe("findInvalidTree with objects of unknown type", () => {
	it.each([{ unknownTypes: true }, { unknownTypes: false }])(
		"still checks stored pack trees (unknown types: $unknownTypes)",
		async ({ unknownTypes }) => {
			mode.unknownTypes = unknownTypes;
			try {
				const source = makeRepo();
				const blob = await git.writeBlob({
					...source,
					blob: new TextEncoder().encode("x\n"),
				});
				const entry = (name: string) =>
					Uint8Array.from([
						...new TextEncoder().encode(`100644 ${name}\0`),
						...hex(blob),
					]);
				const good = await git.writeObject({
					...source,
					type: "tree",
					format: "content",
					object: entry("ok.txt"),
				});
				const bad = await git.writeObject({
					...source,
					type: "tree",
					format: "content",
					object: entry(""),
				});
				const { packfile } = await git.packObjects({
					...source,
					oids: [blob, good, bad],
				});
				if (!packfile) throw new Error("missing test pack");

				const target = makeRepo();
				await storePack(target, packfile);
				expect(await findInvalidTree(target, [blob, good])).toBeNull();
				expect(await findInvalidTree(target, [blob, good, bad])).toContain(
					`object ${bad}: emptyName`,
				);
			} finally {
				mode.unknownTypes = false;
			}
		},
	);

	it("stops scheduling reads once the first bad tree is found", async () => {
		mode.unknownTypes = true;
		const read = vi.spyOn(git, "readObject").mockResolvedValue({
			type: "tree",
			object: Uint8Array.from([
				...new TextEncoder().encode("100644 \0"),
				...hex("ab".repeat(20)),
			]),
			oid: "ab".repeat(20),
			format: "content",
		});
		try {
			const oids = Array.from({ length: 257 }, (_, i) =>
				i.toString(16).padStart(40, "0"),
			);
			expect(await findInvalidTree(makeRepo(), oids)).toContain("emptyName");
			expect(read).toHaveBeenCalledTimes(256);
		} finally {
			read.mockRestore();
			mode.unknownTypes = false;
		}
	});

	it("rejects an object it cannot read", async () => {
		const missing = "ab".repeat(20);
		expect(await findInvalidTree(makeRepo(), [missing])).toBe(
			`object ${missing}: unreadable object`,
		);
	});
});
