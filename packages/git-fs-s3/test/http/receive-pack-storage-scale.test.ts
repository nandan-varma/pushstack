import { afterEach, describe, expect, it, vi } from "vitest";
import { pktLine } from "../../src/http/pkt-line.js";
import {
	applyReceivePack,
	parseReceivePackBody,
} from "../../src/http/receive-pack.js";
import {
	createGitFs,
	MemoryObjectStore,
	type ObjectStore,
} from "../../src/index.js";
import type { Repo } from "../../src/ops/index.js";
import { createPackedObjectsRepo } from "../../src/packed-objects-fs.js";
import { scratchGit } from "../support/git-cli.js";

const ZERO_OID = "0".repeat(40);
afterEach(() => vi.restoreAllMocks());

function countingStore(): { store: ObjectStore; calls: string[] } {
	const inner = new MemoryObjectStore();
	const calls: string[] = [];
	const store: ObjectStore = {
		async get(key) {
			calls.push(`GET ${key}`);
			return inner.get(key);
		},
		async getRange(key, start, end) {
			calls.push(`RANGE ${key}`);
			return inner.getRange(key, start, end);
		},
		async getStream(key, range) {
			calls.push(`STREAM ${key}`);
			return inner.getStream(key, range);
		},
		async putStream(key, stream) {
			calls.push(`PUTSTREAM ${key}`);
			return inner.putStream(key, stream);
		},
		async copy(from, to) {
			calls.push(`COPY ${from} ${to}`);
			return inner.copy(from, to);
		},
		async put(key, data) {
			calls.push(`PUT ${key}`);
			return inner.put(key, data);
		},
		async delete(key) {
			calls.push(`DELETE ${key}`);
			return inner.delete(key);
		},
		async head(key) {
			calls.push(`HEAD ${key}`);
			return inner.head(key);
		},
		async list(prefix, options) {
			calls.push(`LIST ${prefix}`);
			return inner.list(prefix, options);
		},
	};
	return { store, calls };
}

const readCalls = (calls: readonly string[]) =>
	calls.filter((call) => /^(GET|RANGE|STREAM|HEAD|LIST) /.test(call)).length;
const packReads = (calls: readonly string[]) =>
	calls.filter((call) => /^(GET|RANGE|STREAM) .*\.pack$/.test(call)).length;

function body(oldOid: string, newOid: string, pack: Uint8Array): Uint8Array {
	const line = pktLine(`${oldOid} ${newOid} refs/heads/main\0report-status\n`);
	const out = new Uint8Array(line.length + 4 + pack.length);
	out.set(line, 0);
	out.set(new TextEncoder().encode("0000"), line.length);
	out.set(pack, line.length + 4);
	return out;
}

function fastImport(git: ReturnType<typeof scratchGit>["git"], stream: string) {
	git(["fast-import", "--quiet"], stream);
}

/** A history where each commit changes one file and keeps an earlier subtree and blob. */
function buildHistory(
	git: ReturnType<typeof scratchGit>["git"],
	commits: number,
) {
	const fixed = "fixed content shared by every commit\n";
	const nested = "nested content under a reused subtree\n";
	let stream = "";
	stream += `blob\nmark :1\ndata ${Buffer.byteLength(fixed)}\n${fixed}`;
	stream += `blob\nmark :2\ndata ${Buffer.byteLength(nested)}\n${nested}`;
	for (let i = 0; i < commits; i++) {
		const content = `version ${i}\n${"shared line of text for delta compression\n".repeat(300)}`;
		stream += `blob\nmark :${3 + i}\ndata ${Buffer.byteLength(content)}\n${content}`;
		const message = `commit ${i}\n`;
		stream += `commit refs/heads/main\nmark :${1000 + i}\nauthor T <t@example.com> ${1700000000 + i * 60} +0000\ncommitter T <t@example.com> ${1700000000 + i * 60} +0000\ndata ${Buffer.byteLength(message)}\n${message}`;
		if (i > 0) stream += `from :${1000 + i - 1}\n`;
		stream += `M 100644 :${3 + i} big.txt\n`;
		if (i === 0) {
			stream += `M 100644 :1 fixed.txt\n`;
			stream += `M 100644 :2 dir/nested.txt\n`;
		}
		stream += "\n";
	}
	fastImport(git, stream);
}

describe("receive-pack storage reads scale with packs, not objects", () => {
	it("accepts an incremental push reusing packed subtrees and blobs with bounded reads", async () => {
		const { git: cli } = scratchGit();
		buildHistory(cli, 80);
		const first = cli(["rev-parse", "refs/heads/main"]).toString().trim();
		const { store, calls } = countingStore();
		const fs = createGitFs(store);
		fs.registerGitdir("git", { absentFiles: ["packed-refs", "shallow"] });
		const makeRepo = (): Repo =>
			createPackedObjectsRepo({ fs, gitdir: "git", cache: {} });
		const options = { defaultBranch: "main", repack: false as const };

		const firstPack = new Uint8Array(
			cli(["pack-objects", "--stdout", "--revs"], `${first}\n`),
		);
		const initial = await applyReceivePack(
			makeRepo(),
			parseReceivePackBody(body(ZERO_OID, first, firstPack)),
			options,
		);
		expect(initial.results).toEqual([{ refName: "refs/heads/main", ok: true }]);
		expect(packReads(calls)).toBeLessThanOrEqual(8);
		expect(readCalls(calls)).toBeLessThanOrEqual(40);

		// A commit whose only new object is the commit itself: its tree, nested
		// subtree, and blobs all come from the pack the first push stored.
		const second = cli([
			"-c",
			"user.name=T",
			"-c",
			"user.email=t@example.com",
			"commit-tree",
			`${first}^{tree}`,
			"-p",
			first,
			"-m",
			"reuse everything",
		])
			.toString()
			.trim();
		const changed = new Uint8Array(
			cli(["pack-objects", "--stdout", "--revs"], `${second}\n^${first}\n`),
		);
		calls.length = 0;
		const incremental = await applyReceivePack(
			makeRepo(),
			parseReceivePackBody(body(first, second, changed)),
			options,
		);
		expect(incremental.results).toEqual([
			{ refName: "refs/heads/main", ok: true },
		]);
		expect(readCalls(calls)).toBeLessThanOrEqual(40);
		expect(packReads(calls)).toBeLessThanOrEqual(8);
	});

	it("accepts a new tree that reuses a subtree and blob from the previous push", async () => {
		const { git: cli } = scratchGit();
		buildHistory(cli, 8);
		const first = cli(["rev-parse", "refs/heads/main"]).toString().trim();
		const firstPack = new Uint8Array(
			cli(["pack-objects", "--stdout", "--revs"], `${first}\n`),
		);
		const oldTree = cli(["rev-parse", `${first}^{tree}`])
			.toString()
			.trim();
		const addedBlob = cli(["hash-object", "-w", "--stdin"], "new\n")
			.toString()
			.trim();
		const existing = cli(["ls-tree", oldTree]).toString().trimEnd();
		const nextTree = cli(
			["mktree"],
			`${existing}\n100644 blob ${addedBlob}\tadded.txt\n`,
		)
			.toString()
			.trim();
		const second = cli([
			"-c",
			"user.name=T",
			"-c",
			"user.email=t@example.com",
			"commit-tree",
			nextTree,
			"-p",
			first,
			"-m",
			"next",
		])
			.toString()
			.trim();
		const added = cli([
			"rev-list",
			"--objects",
			second,
			`^${first}`,
		]).toString();
		expect(added).not.toContain("big.txt");
		expect(added).not.toContain("dir");
		const secondPack = new Uint8Array(
			cli(["pack-objects", "--stdout", "--revs"], `${second}\n^${first}\n`),
		);
		const { store } = countingStore();
		const fs = createGitFs(store);
		fs.registerGitdir("git", { absentFiles: ["packed-refs", "shallow"] });
		const options = { defaultBranch: "main", repack: false as const };
		expect(
			(
				await applyReceivePack(
					createPackedObjectsRepo({ fs, gitdir: "git", cache: {} }),
					parseReceivePackBody(body(ZERO_OID, first, firstPack)),
					options,
				)
			).results,
		).toEqual([{ refName: "refs/heads/main", ok: true }]);
		const incremental = await applyReceivePack(
			createPackedObjectsRepo({ fs, gitdir: "git", cache: {} }),
			parseReceivePackBody(body(first, second, secondPack)),
			options,
		);
		expect(incremental.results).toEqual([
			{ refName: "refs/heads/main", ok: true },
		]);
	});
});
