import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateSync, type Zlib } from "node:zlib";
import git from "isomorphic-git";
import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import { crc32 } from "../src/crc32.js";
import { rawFs } from "../src/http/types.js";
import {
	createGitFs,
	createPackedObjectsRepo,
	getObjectSizes,
	getPackReader,
	MemoryObjectStore,
	ObjectTooLargeError,
	PackVanishedError,
} from "../src/index.js";
import {
	getCommitDiff,
	getCommitLog,
	listBranches,
	listTreeEntries,
	type Repo,
	withPackedWrites,
} from "../src/ops/index.js";
import {
	OBJ_BLOB,
	OBJ_COMMIT,
	OBJ_OFS_DELTA,
	OBJ_REF_DELTA,
	OBJ_TREE,
	readEntryHeader,
} from "../src/pack-entry.js";
import { writePackIdx } from "../src/pack-idx-write.js";
import { encodePack, storePack } from "../src/pack-write.js";

const gitdir = "git";
const packDir = `${gitdir}/objects/pack`;
const oldPath = "sub/file.txt";
const absent = "0123456789abcdef0123456789abcdef01234567";

function loosePath(oid: string): string {
	return `${gitdir}/objects/${oid.slice(0, 2)}/${oid.slice(2)}`;
}

function fixtureFiles(dir: string, key = gitdir): Array<[string, Uint8Array]> {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const path = join(dir, entry.name);
		const childKey = `${key}/${entry.name}`;
		return entry.isDirectory()
			? fixtureFiles(path, childKey)
			: [[childKey, readFileSync(path)]];
	});
}

async function loadRepo(files: Array<[string, Uint8Array]>) {
	const store = new MemoryObjectStore();
	const get = vi.spyOn(store, "get");
	const range = vi.spyOn(store, "getRange");
	await Promise.all(files.map(([key, bytes]) => store.put(key, bytes)));
	const fs = createGitFs(store, { looseObjectHints: true });
	const repo = { fs, gitdir, cache: {} } satisfies Repo;
	return { repo, store, get, range };
}

function thinIndex(pack: Buffer, deltaOid: string, baseOid: string) {
	const objects = pack.readUInt32BE(8);
	const entries = [];
	let offset = 12;
	let refDeltas = 0;
	for (let i = 0; i < objects; i++) {
		const header = readEntryHeader(pack, offset);
		let dataStart = offset + header.length;
		const types: Record<number, string> = {
			[OBJ_BLOB]: "blob",
			[OBJ_COMMIT]: "commit",
			[OBJ_TREE]: "tree",
		};
		if (header.type === OBJ_REF_DELTA) {
			expect(pack.subarray(dataStart, dataStart + 20).toString("hex")).toBe(
				baseOid,
			);
			dataStart += 20;
			refDeltas++;
		} else {
			expect(types[header.type]).toBeDefined();
		}
		const { buffer, engine } = inflateSync(pack.subarray(dataStart), {
			info: true,
		}) as unknown as { buffer: Buffer; engine: Zlib };
		const end = dataStart + engine.bytesWritten;
		const oid =
			header.type === OBJ_REF_DELTA
				? deltaOid
				: createHash("sha1")
						.update(`${types[header.type]} ${buffer.length}\0`)
						.update(buffer)
						.digest("hex");
		entries.push({ oid, offset, crc32: crc32(pack.subarray(offset, end)) });
		offset = end;
	}
	expect(refDeltas).toBe(1);
	expect(offset).toBe(pack.length - 20);
	expect(entries.map(({ oid }) => oid)).not.toContain(baseOid);
	return writePackIdx(entries, pack.subarray(-20));
}

describe("packed objects filesystem", () => {
	let scratch: string;
	let cli: (args: string[], input?: string) => Buffer;
	let packedFiles: Array<[string, Uint8Array]>;
	let thinFiles: Array<[string, Uint8Array]>;
	let head: string;
	let tree: string;
	let baseBlob: string;
	let deepestBlob: string;
	let thinBlob: string;
	let looseBlob: string;
	const text = (args: string[], input?: string) =>
		cli(args, input).toString("utf8").trim();

	beforeAll(() => {
		scratch = mkdtempSync(join(tmpdir(), "packed-objects-fs-"));
		const cwd = join(scratch, "repository");
		const home = join(scratch, "home");
		mkdirSync(cwd);
		mkdirSync(home);
		const env = {
			PATH: process.env.PATH,
			HOME: home,
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_AUTHOR_NAME: "Test",
			GIT_AUTHOR_EMAIL: "test@example.com",
			GIT_COMMITTER_NAME: "Test",
			GIT_COMMITTER_EMAIL: "test@example.com",
		};
		cli = (args, input) => execFileSync("git", args, { cwd, env, input });
		cli(["init", "-q", "-b", "main", "--object-format=sha1"]);
		mkdirSync(join(cwd, "sub"));
		const file = join(cwd, oldPath);
		const lines = Array.from(
			{ length: 2600 },
			(_, i) =>
				`${i} ${createHash("sha256").update(String(i)).digest("hex")}\n`,
		);
		for (let i = 0; i < 12; i++) {
			lines[i * 127] = `change ${i}\n`;
			writeFileSync(file, lines.join(""));
			cli(["add", oldPath]);
			cli(["commit", "-qm", `Version ${i}`]);
		}
		cli(["-c", "pack.threads=1", "gc", "--aggressive"]);
		head = text(["rev-parse", "HEAD"]);
		tree = text(["rev-parse", "HEAD^{tree}"]);
		baseBlob = text(["rev-parse", `HEAD:${oldPath}`]);
		looseBlob = text(["hash-object", "-w", "--stdin"], "genuinely loose\n");
		const directory = join(cwd, ".git");
		packedFiles = fixtureFiles(directory);
		const packed = packedFiles.find(([key]) => key.endsWith(".pack"));
		if (!packed) throw new Error("git gc produced no pack");
		const [packKey, packBytes] = packed;
		const index = join(
			directory,
			"objects/pack",
			packKey.split("/").at(-1) as string,
		).replace(/\.pack$/, ".idx");
		const chain = text(["verify-pack", "-v", index])
			.split("\n")
			.map((line) => line.split(/\s+/))
			.find((fields) => fields[1] === "blob" && Number(fields[5]) >= 2);
		if (!chain?.[0]) throw new Error("git gc produced no blob delta chain");
		deepestBlob = chain[0];
		expect(readEntryHeader(packBytes, Number(chain[4])).type).toBe(
			OBJ_OFS_DELTA,
		);

		lines[1800] = "new thin pack change\n";
		writeFileSync(file, lines.join(""));
		cli(["commit", "-qam", "Thin pack tip"]);
		thinBlob = text(["rev-parse", `HEAD:${oldPath}`]);
		const thin = cli(
			["pack-objects", "--stdout", "--thin", "--revs", "--threads=1"],
			`HEAD\n^${head}\n`,
		);
		const base = `${packDir}/pack-${thin.subarray(-20).toString("hex")}`;
		thinFiles = [
			[`${base}.pack`, thin],
			[`${base}.idx`, thinIndex(thin, thinBlob, baseBlob)],
		];
	});

	afterEach(() => vi.restoreAllMocks());
	afterAll(() => {
		if (scratch) rmSync(scratch, { recursive: true });
	});

	it("matches raw isomorphic-git plumbing and native Git without whole pack reads", async () => {
		const { repo: raw } = await loadRepo(packedFiles);
		const { repo, get, range } = await loadRepo(packedFiles);
		const adapted = createPackedObjectsRepo(repo);

		const blob = await git.readBlob({ ...adapted, oid: deepestBlob });
		expect(blob).toEqual(await git.readBlob({ ...raw, oid: deepestBlob }));
		expect(Buffer.from(blob.blob)).toEqual(
			cli(["cat-file", "blob", deepestBlob]),
		);
		expect(range.mock.calls.length).toBeGreaterThanOrEqual(1);
		expect(range.mock.calls.length).toBeLessThanOrEqual(12);
		const packSize =
			packedFiles.find(([key]) => key.endsWith(".pack"))?.[1].byteLength ?? 0;
		for (const [, start, end] of range.mock.calls) {
			expect((end as number) - (start as number) + 1).toBeLessThan(packSize);
		}

		const log = await git.log({ ...adapted, ref: "main" });
		expect(log).toEqual(await git.log({ ...raw, ref: "main" }));
		expect(log.map(({ oid }) => oid)).toEqual(
			text(["rev-list", head]).split("\n"),
		);

		const commit = await git.readCommit({ ...adapted, oid: head });
		expect(commit).toEqual(await git.readCommit({ ...raw, oid: head }));
		expect(commit.commit.tree).toBe(tree);
		expect(commit.payload).toBe(cli(["cat-file", "commit", head]).toString());

		const treeRead = await git.readTree({ ...adapted, oid: tree });
		expect(treeRead).toEqual(await git.readTree({ ...raw, oid: tree }));
		expect(treeRead.tree.map(({ path }) => path)).toEqual(
			text(["ls-tree", "--name-only", tree]).split("\n"),
		);

		for (const oid of [looseBlob, baseBlob, head]) {
			const actual = await git.readObject({
				...adapted,
				oid,
				format: "content",
			});
			const expected = await git.readObject({ ...raw, oid, format: "content" });
			expect(actual).toEqual({
				...expected,
				source: loosePath(oid).slice(gitdir.length + 1),
			});
			expect(Buffer.from(actual.object as Uint8Array)).toEqual(
				cli(["cat-file", actual.type, oid]),
			);
		}

		const short = deepestBlob.slice(0, 7);
		expect(await git.expandOid({ ...adapted, oid: short })).toBe(
			await git.expandOid({ ...raw, oid: short }),
		);
		expect(await git.expandOid({ ...adapted, oid: short })).toBe(
			text(["rev-parse", short]),
		);
		expect(await git.resolveRef({ ...adapted, ref: "main" })).toBe(
			await git.resolveRef({ ...raw, ref: "main" }),
		);
		expect(await git.resolveRef({ ...adapted, ref: "main" })).toBe(head);
		const paths = await git.listFiles({ ...adapted, ref: head });
		expect(paths).toEqual(await git.listFiles({ ...raw, ref: head }));
		expect(paths).toEqual(
			text(["ls-tree", "-r", "--name-only", head]).split("\n"),
		);
		const walk = (repo: Repo) =>
			git.walk({
				...repo,
				trees: [git.TREE({ ref: head })],
				map: async (path, [entry]) =>
					(await entry?.type()) === "blob" ? path : undefined,
			});
		expect(await walk(adapted)).toEqual(await walk(raw));
		expect(await walk(adapted)).toEqual(paths);
		expect(get.mock.calls.some(([key]) => key.endsWith(".pack"))).toBe(false);
	});

	it("matches package history, tree, diff and branch operations", async () => {
		const { repo: raw } = await loadRepo(packedFiles);
		const { repo, get } = await loadRepo(packedFiles);
		const adapted = createPackedObjectsRepo(repo);
		const log = await getCommitLog(adapted, { ref: "main" });
		expect(log).toEqual(await getCommitLog(raw, { ref: "main" }));
		expect(log.map(({ oid }) => oid)).toEqual(
			text(["rev-list", head]).split("\n"),
		);
		const treeEntries = await listTreeEntries(adapted, tree);
		expect(treeEntries).toEqual(await listTreeEntries(raw, tree));
		expect(treeEntries.map(({ path }) => path)).toEqual(
			text(["ls-tree", "--name-only", tree]).split("\n"),
		);
		const diff = await getCommitDiff(adapted, head);
		expect(diff).toEqual(await getCommitDiff(raw, head));
		expect(diff.files.map(({ path }) => path)).toEqual(
			text(["diff-tree", "--no-commit-id", "--name-only", "-r", head]).split(
				"\n",
			),
		);
		const branches = await listBranches(adapted);
		expect(branches).toEqual(await listBranches(raw));
		expect(branches).toEqual([{ name: "main", commit: head, isDefault: true }]);
		expect(get.mock.calls.some(([key]) => key.endsWith(".pack"))).toBe(false);
	});

	it("resolves a true thin REF_DELTA against a separate git gc pack", async () => {
		const files = [...packedFiles, ...thinFiles];
		const { repo: raw } = await loadRepo(files);
		const { repo, get, range } = await loadRepo(files);
		const blob = await git.readBlob({
			...createPackedObjectsRepo(repo),
			oid: thinBlob,
		});
		expect(blob).toEqual(await git.readBlob({ ...raw, oid: thinBlob }));
		expect(Buffer.from(blob.blob)).toEqual(cli(["cat-file", "blob", thinBlob]));
		const packReads = range.mock.calls
			.map(([key]) => key)
			.filter((key) => key.endsWith(".pack"));
		expect(new Set(packReads).size).toBe(2);
		expect(packReads.length).toBeLessThanOrEqual(12);
		expect(get.mock.calls.some(([key]) => key.endsWith(".pack"))).toBe(false);
	});

	it("hides pack files only in the adapter and gives loose files priority", async () => {
		const { repo, range } = await loadRepo(packedFiles);
		const adapted = createPackedObjectsRepo(repo);
		const view = (adapted.fs as typeof repo.fs).promises;
		const raw = rawFs(adapted);
		expect(raw).toBe(repo.fs.promises);
		const names = await raw.readdir(packDir);
		expect(names).toEqual(
			expect.arrayContaining([
				expect.stringMatching(/\.pack$/),
				expect.stringMatching(/\.idx$/),
			]),
		);
		expect(await view.readdir(`${packDir}/`)).toEqual([]);
		expect(await view.readdir(`${gitdir}/objects`)).toContain("pack");
		for (const name of names.filter((name) => /\.(idx|pack)$/.test(name))) {
			const path = `/${packDir}/${name}`;
			await expect(view.readFile(path)).rejects.toMatchObject({
				code: "ENOENT",
			});
			await expect(view.stat(path)).rejects.toMatchObject({ code: "ENOENT" });
			await expect(view.lstat(path)).rejects.toMatchObject({ code: "ENOENT" });
		}
		expect((await view.stat(loosePath(baseBlob))).isFile()).toBe(true);
		expect((await view.lstat(loosePath(baseBlob))).isFile()).toBe(true);
		expect(range.mock.calls.some(([key]) => key.endsWith(".pack"))).toBe(false);
		expect(await view.readFile(loosePath(looseBlob))).toEqual(
			await raw.readFile(loosePath(looseBlob)),
		);

		const newLoosePath = loosePath(`${baseBlob.slice(0, 2)}${absent.slice(2)}`);
		await view.writeFile(newLoosePath, "loose in the same directory");
		const prefixDir = loosePath(baseBlob).slice(0, -39);
		expect(await view.readdir(prefixDir)).toEqual(
			expect.arrayContaining([baseBlob.slice(2), absent.slice(2)]),
		);
		await view.writeFile(loosePath(baseBlob), "loose override");
		expect(await view.readFile(loosePath(baseBlob), "utf8")).toBe(
			"loose override",
		);
	});

	it("shares fetched pack blocks between readers of one repository", async () => {
		const { repo, range } = await loadRepo(packedFiles);
		await git.readCommit({ ...createPackedObjectsRepo(repo), oid: head });
		const packReads = () =>
			range.mock.calls.filter(([key]) => key.endsWith(".pack")).length;
		expect(packReads()).toBeGreaterThan(0);
		range.mockClear();
		// A new reader per call is how the app builds repositories; the parent
		// commit sits next to its child in the pack, in the block already read.
		const parent = text(["rev-parse", `${head}~1`]);
		await git.readCommit({ ...createPackedObjectsRepo(repo), oid: parent });
		expect(packReads()).toBe(0);
	});

	it("lists packs once per handle, and again after a failed listing", async () => {
		const { repo, store } = await loadRepo(packedFiles);
		const listings = vi.spyOn(store, "list");
		const packLists = () =>
			listings.mock.calls.filter(([key]) => key === `${packDir}/`).length;
		const adapted = createPackedObjectsRepo(repo);
		await git.readCommit({ ...adapted, oid: head });
		const sizes = await getObjectSizes(adapted, [baseBlob, deepestBlob]);
		expect(sizes.get(baseBlob)).toEqual(expect.any(Number));
		expect(getPackReader(adapted)).toBe(getPackReader(adapted));
		expect(packLists()).toBe(1);

		listings.mockRejectedValueOnce(new Error("storage unavailable"));
		const flaky = createPackedObjectsRepo(repo);
		await expect(getPackReader(flaky).packs()).rejects.toThrow(
			"storage unavailable",
		);
		expect(await getPackReader(flaky).packs()).not.toHaveLength(0);
	});

	it("reports missing objects and preserves the size limit even with a warm cache", async () => {
		const { repo, range } = await loadRepo(packedFiles);
		const adapted = createPackedObjectsRepo(repo);
		await expect(
			git.readBlob({ ...adapted, oid: absent }),
		).rejects.toMatchObject({ code: "NotFoundError" });
		await git.readBlob({ ...adapted, oid: deepestBlob });
		const limited = createPackedObjectsRepo(repo, { maxObjectBytes: 128 });
		range.mockClear();
		await expect(
			git.readBlob({ ...limited, oid: deepestBlob }),
		).rejects.toBeInstanceOf(ObjectTooLargeError);
		expect(range.mock.calls.some(([key]) => key.endsWith(".pack"))).toBe(false);
	});

	it("throttles misses and recovers from a repack deleting a listed pack", async () => {
		const { repo, store } = await loadRepo(packedFiles);
		const now = vi.spyOn(Date, "now").mockReturnValue(10_000);
		const listings = vi.spyOn(store, "list");
		const adapted = createPackedObjectsRepo(repo);
		const oldPacks = await rawFs(repo).readdir(packDir);
		listings.mockClear();
		const stat = (adapted.fs as typeof repo.fs).promises.stat;
		expect((await stat(loosePath(head))).isFile()).toBe(true);
		const target = {
			type: "blob" as const,
			content: new TextEncoder().encode("repack addition"),
		};
		const replacement = await storePack(
			repo,
			await encodePack([
				{
					type: "commit",
					content: new Uint8Array(cli(["cat-file", "commit", head])),
				},
				target,
			]),
		);
		const newOid = replacement.oids.find((oid) => oid !== head) as string;
		await Promise.all(
			oldPacks.map((name) => rawFs(repo).unlink(`${packDir}/${name}`)),
		);
		const read = (oid: string) =>
			git.readObject({ ...adapted, oid, format: "content" });
		await expect(read(head)).rejects.toBeInstanceOf(PackVanishedError);
		for (let i = 0; i < 2; i++) {
			await expect(read(newOid)).rejects.toMatchObject({
				code: "NotFoundError",
			});
		}
		expect(
			listings.mock.calls.filter(([key]) => key === `${packDir}/`),
		).toHaveLength(1);
		now.mockReturnValue(12_000);
		const [kept, written] = await Promise.all([read(head), read(newOid)]);
		expect(kept.type).toBe("commit");
		expect(written.object).toEqual(expect.any(Uint8Array));
		expect(Buffer.from(written.object as Uint8Array).toString()).toBe(
			"repack addition",
		);
		expect(
			listings.mock.calls.filter(([key]) => key === `${packDir}/`),
		).toHaveLength(2);
		await expect(read(baseBlob)).rejects.toMatchObject({
			code: "NotFoundError",
		});
	});

	it("keeps pending packed writes visible and reads the new raw pack immediately after flushing", async () => {
		const { repo, get } = await loadRepo(packedFiles);
		const adapted = createPackedObjectsRepo(repo);
		const original = await git.readBlob({ ...adapted, oid: baseBlob });
		const content = new TextEncoder().encode("new packed write");
		const oid = await withPackedWrites(
			adapted,
			async (pending) => {
				expect(await git.readBlob({ ...pending, oid: baseBlob })).toEqual(
					original,
				);
				const oid = await git.writeBlob({ ...pending, blob: content });
				expect((await git.readBlob({ ...pending, oid })).blob).toEqual(content);
				return oid;
			},
			{ keepUntil: new Date("2030-01-01") },
		);
		expect((await git.readBlob({ ...adapted, oid })).blob).toEqual(content);
		await expect(rawFs(adapted).readFile(loosePath(oid))).rejects.toMatchObject(
			{ code: "ENOENT" },
		);
		expect(await rawFs(adapted).readdir(packDir)).toEqual(
			expect.arrayContaining([expect.stringMatching(/\.keep$/)]),
		);
		expect(get.mock.calls.some(([key]) => key.endsWith(".pack"))).toBe(false);
	});
});
