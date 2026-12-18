import git from "isomorphic-git";
import { describe, expect, it, vi } from "vitest";
import { pktLine } from "../../src/http/pkt-line.js";
import {
	applyReceivePack,
	parseReceivePackBody,
	receivePackResponse,
} from "../../src/http/receive-pack.js";
import { rawFs } from "../../src/http/types.js";
import { createGitFs, MemoryObjectStore } from "../../src/index.js";
import {
	authorNow,
	commitFilesToBare,
	type Repo,
} from "../../src/ops/index.js";

const author = authorNow("Test", "test@example.com");
const ZERO_OID = "0".repeat(40);

function makeRepo(): Repo {
	const fs = createGitFs(new MemoryObjectStore());
	return { fs, gitdir: "git", cache: {} };
}

function makeRepoWithStore(): { repo: Repo; store: MemoryObjectStore } {
	const store = new MemoryObjectStore();
	return { repo: { fs: createGitFs(store), gitdir: "git", cache: {} }, store };
}

/**
 * Build a real packfile for a single new commit on top of `parentOid` (or a
 * root commit if undefined), by staging the commit's objects into `staging`
 * (any scratch repo) and packing them with the real isomorphic-git
 * packObjects — the same shape a real `git push` sends on the wire.
 */
async function buildPushPack(
	staging: Repo,
	parentOid: string | undefined,
	message: string,
): Promise<{ packfile: Uint8Array; commitOid: string }> {
	const blobOid = await git.writeBlob({
		...staging,
		blob: new TextEncoder().encode(`${message}\n`),
	});
	const treeOid = await git.writeTree({
		...staging,
		tree: [{ path: "file.txt", mode: "100644", type: "blob", oid: blobOid }],
	});
	const commitOid = await git.writeCommit({
		...staging,
		commit: {
			message: `${message}\n`,
			tree: treeOid,
			parent: parentOid ? [parentOid] : [],
			author,
			committer: author,
		},
	});
	const oids = [blobOid, treeOid, commitOid];
	const { packfile } = await git.packObjects({ ...staging, oids });
	return { packfile: packfile ?? new Uint8Array(), commitOid };
}

describe("applyReceivePack", () => {
	it("initializes an empty repo and accepts the first push", async () => {
		const repo = makeRepo();
		const staging = makeRepo();
		await git.init({
			...staging,
			dir: staging.gitdir,
			bare: true,
			defaultBranch: "main",
		});
		const { packfile, commitOid } = await buildPushPack(
			staging,
			undefined,
			"first",
		);

		const body = concatBuffers(
			pktLine(`${ZERO_OID} ${commitOid} refs/heads/main\n`),
			new TextEncoder().encode("0000"),
			packfile,
		);

		const { results, stalePackPaths } = await applyReceivePack(
			repo,
			parseReceivePackBody(body),
			{ defaultBranch: "main" },
		);

		expect(results).toEqual([{ refName: "refs/heads/main", ok: true }]);
		expect(stalePackPaths).toEqual([]);

		const headOid = await git.resolveRef({ ...repo, ref: "refs/heads/main" });
		expect(headOid).toBe(commitOid);
		const { blob } = await git.readBlob({
			...repo,
			oid: headOid,
			filepath: "file.txt",
		});
		expect(new TextDecoder().decode(blob)).toBe("first\n");
	});

	it("rejects a non-fast-forward push whose oldOid no longer matches", async () => {
		const repo = makeRepo();
		const staging = makeRepo();
		await git.init({
			...staging,
			dir: staging.gitdir,
			bare: true,
			defaultBranch: "main",
		});
		const first = await buildPushPack(staging, undefined, "first");
		await applyReceivePack(
			repo,
			parseReceivePackBody(
				concatBuffers(
					pktLine(`${ZERO_OID} ${first.commitOid} refs/heads/main\n`),
					new TextEncoder().encode("0000"),
					first.packfile,
				),
			),
			{ defaultBranch: "main" },
		);

		// Client still thinks main is at ZERO_OID (stale) — server disagrees.
		const second = await buildPushPack(staging, first.commitOid, "second");
		const { results } = await applyReceivePack(
			repo,
			parseReceivePackBody(
				concatBuffers(
					pktLine(`${ZERO_OID} ${second.commitOid} refs/heads/main\n`),
					new TextEncoder().encode("0000"),
					second.packfile,
				),
			),
			{ defaultBranch: "main" },
		);

		expect(results[0]?.ok).toBe(false);
		expect(results[0]?.reason).toContain("non-fast-forward");
		const headOid = await git.resolveRef({ ...repo, ref: "refs/heads/main" });
		expect(headOid).toBe(first.commitOid);
	});

	it("refuses refs that collide as file and directory, applying the rest", async () => {
		const repo = makeRepo();
		const staging = makeRepo();
		await git.init({
			...staging,
			dir: staging.gitdir,
			bare: true,
			defaultBranch: "main",
		});
		const first = await buildPushPack(staging, undefined, "first");
		const push = (...lines: string[]) =>
			applyReceivePack(
				repo,
				parseReceivePackBody(
					concatBuffers(
						...lines.map((line) => pktLine(`${line}\n`)),
						new TextEncoder().encode("0000"),
						first.packfile,
					),
				),
				{ defaultBranch: "main" },
			);
		await push(
			`${ZERO_OID} ${first.commitOid} refs/heads/main`,
			`${ZERO_OID} ${first.commitOid} refs/heads/dd`,
		);
		const { results } = await push(
			`${ZERO_OID} ${first.commitOid} refs/heads/dd/ee`,
			`${ZERO_OID} ${first.commitOid} refs/heads/ok`,
			// Two creations in one push that collide with each other.
			`${ZERO_OID} ${first.commitOid} refs/heads/x`,
			`${ZERO_OID} ${first.commitOid} refs/heads/x/y`,
		);
		expect(results.map((r) => [r.refName, r.ok])).toEqual([
			["refs/heads/dd/ee", false],
			["refs/heads/ok", true],
			["refs/heads/x", true],
			["refs/heads/x/y", false],
		]);
		expect(results[0]?.reason).toBe(
			"cannot lock ref 'refs/heads/dd/ee': 'refs/heads/dd' exists",
		);
		expect(await git.listBranches(repo)).toEqual(["dd", "main", "ok", "x"]);
	});

	it("rejects a path-traversing ref name without touching the filesystem", async () => {
		const repo = makeRepo();
		await git.init({
			...repo,
			dir: repo.gitdir,
			bare: true,
			defaultBranch: "main",
		});
		const evilRef = "refs/heads/../../other-repo/refs/heads/main";
		const evilOid = "a".repeat(40);

		const { results } = await applyReceivePack(
			repo,
			{
				refUpdates: [{ oldOid: ZERO_OID, newOid: evilOid, refName: evilRef }],
				packData: new Uint8Array(),
			},
			{ defaultBranch: "main" },
		);

		expect(results).toEqual([
			{ refName: evilRef, ok: false, reason: "invalid ref name" },
		]);
		await expect(
			git.resolveRef({ ...repo, ref: "refs/heads/main" }),
		).rejects.toThrow();
	});

	it("deletes a ref when newOid is all-zero", async () => {
		const repo = makeRepo();
		const staging = makeRepo();
		await git.init({
			...staging,
			dir: staging.gitdir,
			bare: true,
			defaultBranch: "main",
		});
		const { packfile, commitOid } = await buildPushPack(
			staging,
			undefined,
			"first",
		);
		await applyReceivePack(
			repo,
			parseReceivePackBody(
				concatBuffers(
					pktLine(`${ZERO_OID} ${commitOid} refs/heads/doomed\n`),
					new TextEncoder().encode("0000"),
					packfile,
				),
			),
			{ defaultBranch: "main" },
		);

		const { results } = await applyReceivePack(
			repo,
			parseReceivePackBody(
				concatBuffers(
					pktLine(`${commitOid} ${ZERO_OID} refs/heads/doomed\n`),
					new TextEncoder().encode("0000"),
				),
			),
			{ defaultBranch: "main" },
		);

		expect(results).toEqual([{ refName: "refs/heads/doomed", ok: true }]);
		await expect(
			git.resolveRef({ ...repo, ref: "refs/heads/doomed" }),
		).rejects.toThrow();
	});

	it("triggers a repack once the pack-count threshold is crossed, without corrupting history", async () => {
		const repo = makeRepo();
		const staging = makeRepo();
		await git.init({
			...staging,
			dir: staging.gitdir,
			bare: true,
			defaultBranch: "main",
		});

		let parent: string | undefined;
		let lastOid = "";
		for (let i = 0; i < 5; i++) {
			const { packfile, commitOid } = await buildPushPack(
				staging,
				parent,
				`commit ${i}`,
			);
			await applyReceivePack(
				repo,
				parseReceivePackBody(
					concatBuffers(
						pktLine(`${parent ?? ZERO_OID} ${commitOid} refs/heads/main\n`),
						new TextEncoder().encode("0000"),
						packfile,
					),
				),
				{ defaultBranch: "main", repack: { threshold: 3 } },
			);
			parent = commitOid;
			lastOid = commitOid;
		}

		const log = await git.log({ ...repo, ref: "main" });
		expect(log.length).toBe(5);
		const headOid = await git.resolveRef({ ...repo, ref: "refs/heads/main" });
		expect(headOid).toBe(lastOid);
	});

	it("validates a push against pre-existing history in objects proportional to the new commits, not the whole chain", async () => {
		const repo = makeRepo();
		await git.init({
			...repo,
			dir: repo.gitdir,
			bare: true,
			defaultBranch: "main",
		});

		// A long pre-existing chain, written straight to the bare repo (not
		// through applyReceivePack) — the object-graph validation added in
		// ee7ed2f used to re-walk *all* of this on every subsequent push.
		let parent: string | undefined;
		for (let i = 0; i < 25; i++) {
			parent = await commitFilesToBare(repo, {
				branch: "main",
				message: `commit ${i}\n`,
				author,
				files: [{ path: "file.txt", content: `v${i}\n` }],
			});
		}
		const oldTip = parent as string;

		const staging = makeRepo();
		await git.init({
			...staging,
			dir: staging.gitdir,
			bare: true,
			defaultBranch: "main",
		});
		const { packfile, commitOid } = await buildPushPack(
			staging,
			oldTip,
			"new commit",
		);

		const readSpy = vi.spyOn(git, "readObject");
		readSpy.mockClear();

		const { results } = await applyReceivePack(
			repo,
			parseReceivePackBody(
				concatBuffers(
					pktLine(`${oldTip} ${commitOid} refs/heads/main\n`),
					new TextEncoder().encode("0000"),
					packfile,
				),
			),
			// Seeding committed one pack per commit, so a repack would run its
			// own whole-repo walk; this measures validation alone.
			{ defaultBranch: "main", repack: false },
		);

		expect(results).toEqual([{ refName: "refs/heads/main", ok: true }]);
		// Only the new commit's own objects (commit, tree, blob) should have
		// been read — not the 25-commit, 75-object pre-existing chain.
		expect(readSpy.mock.calls.length).toBeLessThan(10);
		readSpy.mockRestore();
	});

	it("bounds a brand-new branch's validation walk at other existing refs' tips", async () => {
		// A new branch has no oldOid of its own (ZERO_OID) to bound its walk
		// against — the common real-world shape of this is a PR branch cut
		// from an already-pushed main. Without also using main's tip as a
		// boundary, creating that branch would re-walk main's entire history
		// on every single PR push.
		const repo = makeRepo();
		await git.init({
			...repo,
			dir: repo.gitdir,
			bare: true,
			defaultBranch: "main",
		});

		let mainTip: string | undefined;
		for (let i = 0; i < 25; i++) {
			mainTip = await commitFilesToBare(repo, {
				branch: "main",
				message: `commit ${i}\n`,
				author,
				files: [{ path: "file.txt", content: `v${i}\n` }],
			});
		}

		const staging = makeRepo();
		await git.init({
			...staging,
			dir: staging.gitdir,
			bare: true,
			defaultBranch: "main",
		});
		const { packfile, commitOid } = await buildPushPack(
			staging,
			mainTip,
			"pr commit",
		);

		const readSpy = vi.spyOn(git, "readObject");
		readSpy.mockClear();

		const { results } = await applyReceivePack(
			repo,
			parseReceivePackBody(
				concatBuffers(
					pktLine(`${ZERO_OID} ${commitOid} refs/heads/pr-branch\n`),
					new TextEncoder().encode("0000"),
					packfile,
				),
			),
			// Seeding committed one pack per commit, so a repack would run its
			// own whole-repo walk; this measures validation alone.
			{ defaultBranch: "main", repack: false },
		);

		expect(results).toEqual([{ refName: "refs/heads/pr-branch", ok: true }]);
		expect(readSpy.mock.calls.length).toBeLessThan(10);
		readSpy.mockRestore();
	});

	it("accepts a new branch at an old commit without re-walking its ancestry", async () => {
		const inner = new MemoryObjectStore();
		const reads: string[] = [];
		const counted: {
			[k: string]: (...args: never[]) => Promise<unknown>;
		} = {};
		for (const name of [
			"get",
			"getRange",
			"getStream",
			"putStream",
			"copy",
			"put",
			"delete",
			"head",
			"list",
		] as const) {
			counted[name] = async (...args: unknown[]) => {
				if (/^(get|getRange|getStream|head|list)$/.test(name)) {
					reads.push(`${name} ${String(args[0])}`);
				}
				return (
					inner as unknown as Record<
						string,
						(...a: unknown[]) => Promise<unknown>
					>
				)[name]?.(...args);
			};
		}
		const repo: Repo = {
			fs: createGitFs(counted as unknown as MemoryObjectStore),
			gitdir: "git",
			cache: {},
		};
		await git.init({
			...repo,
			dir: repo.gitdir,
			bare: true,
			defaultBranch: "main",
		});
		let oldCommit: string | undefined;
		for (let i = 0; i < 40; i++) {
			const oid = await commitFilesToBare(repo, {
				branch: "main",
				message: `commit ${i}\n`,
				author,
				files: [{ path: "file.txt", content: `v${i}\n` }],
			});
			if (i === 10) oldCommit = oid;
		}
		if (!oldCommit) throw new Error("fixture commit missing");

		reads.length = 0;
		const { results } = await applyReceivePack(
			repo,
			parseReceivePackBody(
				concatBuffers(
					pktLine(`${ZERO_OID} ${oldCommit} refs/heads/old-branch\n`),
					new TextEncoder().encode("0000"),
				),
			),
			{ defaultBranch: "main", repack: false },
		);
		// The stored commit is verified once; its ancestry is not re-walked.
		const objectReads = reads.filter((call) => {
			const key = call.slice(call.indexOf(" ") + 1);
			return key.includes("/objects/") && !key.endsWith(".idx");
		});

		expect(results).toEqual([{ refName: "refs/heads/old-branch", ok: true }]);
		expect(objectReads.length).toBeLessThanOrEqual(60);
	});

	it("still accepts a fast-forward push when pre-existing history has become unreadable", async () => {
		// Regression test for a real incident: the object-graph validation
		// walked the *entire* history reachable from the new tip on every
		// push, with no boundary at the ref's previous position. Any single
		// unreadable object anywhere in that history — even one with no
		// relation to the commits actually being pushed — rejected the push
		// with "incomplete object graph". Bounding the walk at the pre-image
		// oid (this file's other test) fixes the common case; this test
		// proves it holds even when the old history is genuinely gone.
		const { repo, store } = makeRepoWithStore();
		await git.init({
			...repo,
			dir: repo.gitdir,
			bare: true,
			defaultBranch: "main",
		});

		const oldTip = await commitFilesToBare(repo, {
			branch: "main",
			message: "old history\n",
			author,
			files: [{ path: "file.txt", content: "v0\n" }],
		});

		// Simulate the old history becoming unreadable (e.g. a lost/expired
		// loose object or pack) by wiping every git object — but not the ref
		// itself, which is what a real bit-rot/GC-bug scenario would look
		// like too: the ref still resolves, its objects don't.
		const { objects } = await store.list("");
		await Promise.all(
			objects
				.filter(({ key }) => key.includes("/objects/"))
				.map(({ key }) => store.delete(key)),
		);

		const staging = makeRepo();
		await git.init({
			...staging,
			dir: staging.gitdir,
			bare: true,
			defaultBranch: "main",
		});
		const { packfile, commitOid } = await buildPushPack(
			staging,
			oldTip,
			"new commit",
		);

		const { results } = await applyReceivePack(
			repo,
			parseReceivePackBody(
				concatBuffers(
					pktLine(`${oldTip} ${commitOid} refs/heads/main\n`),
					new TextEncoder().encode("0000"),
					packfile,
				),
			),
			{ defaultBranch: "main" },
		);

		expect(results).toEqual([{ refName: "refs/heads/main", ok: true }]);
		const headOid = await git.resolveRef({ ...repo, ref: "refs/heads/main" });
		expect(headOid).toBe(commitOid);
	});

	it("accepts a brand-new branch cut from an existing branch whose deeper history has become unreadable", async () => {
		// Same real incident as the test above, but for the shape that
		// actually broke in production: a *new* branch (a PR branch) cut from
		// main, where main's tip itself resolves fine but an object further
		// back in main's history is gone. A new branch has no oldOid of its
		// own, so without also bounding at *other* existing refs' tips (see
		// the "bounds a brand-new branch's..." test above), this walk would
		// still fall through to the hole.
		const { repo, store } = makeRepoWithStore();
		await git.init({
			...repo,
			dir: repo.gitdir,
			bare: true,
			defaultBranch: "main",
		});

		await commitFilesToBare(repo, {
			branch: "main",
			message: "commit that will become unreadable\n",
			author,
			files: [{ path: "file.txt", content: "v0\n" }],
		});
		const { objects: objectsAfterFirstCommit } = await store.list("");
		const firstCommitObjectKeys = objectsAfterFirstCommit
			.map(({ key }) => key)
			.filter((key) => key.includes("/objects/"));

		const mainTip = await commitFilesToBare(repo, {
			branch: "main",
			message: "commit that stays readable\n",
			author,
			files: [{ path: "file.txt", content: "v1\n" }],
		});

		// Only the *older* commit's own objects go missing — mainTip and its
		// tree/blob are untouched, so main's own ref still resolves and reads
		// fine; only a full walk past it would notice the hole.
		await Promise.all(firstCommitObjectKeys.map((key) => store.delete(key)));

		const staging = makeRepo();
		await git.init({
			...staging,
			dir: staging.gitdir,
			bare: true,
			defaultBranch: "main",
		});
		const { packfile, commitOid } = await buildPushPack(
			staging,
			mainTip,
			"pr commit",
		);

		const { results } = await applyReceivePack(
			repo,
			parseReceivePackBody(
				concatBuffers(
					pktLine(`${ZERO_OID} ${commitOid} refs/heads/pr-branch\n`),
					new TextEncoder().encode("0000"),
					packfile,
				),
			),
			{ defaultBranch: "main" },
		);

		expect(results).toEqual([{ refName: "refs/heads/pr-branch", ok: true }]);
	});

	it("keeps the push successful when the post-push repack fails", async () => {
		const repo = makeRepo();
		await git.init({
			...repo,
			dir: repo.gitdir,
			bare: true,
			defaultBranch: "main",
		});
		// One pack per commit, enough that the incoming push crosses the repack
		// threshold so consolidation is attempted.
		for (let i = 0; i < 4; i++) {
			await commitFilesToBare(repo, {
				branch: "main",
				message: `seed ${i}\n`,
				author,
				files: [{ path: "file.txt", content: `${i}\n` }],
			});
		}
		const parentOid = await git.resolveRef({ ...repo, ref: "refs/heads/main" });
		const staging = makeRepo();
		await git.init({
			...staging,
			dir: staging.gitdir,
			bare: true,
			defaultBranch: "main",
		});
		const { packfile, commitOid } = await buildPushPack(
			staging,
			parentOid,
			"pushed",
		);

		// The incoming pack indexes fine; only the consolidated pack the repack
		// writes can't be stored. Arming at the repack step keeps the failure
		// after the ref update, where it used to be reported as a failed push.
		const fsp = rawFs(repo);
		const putStream = fsp.putStream?.bind(fsp);
		if (!putStream) throw new Error("expected streaming support");
		let repacking = false;
		const spy = vi
			.spyOn(fsp, "putStream")
			.mockImplementation((path, stream) =>
				repacking
					? Promise.reject(new Error("storage write failed"))
					: putStream(path, stream),
			);
		const warnings: string[] = [];
		let result: Awaited<ReturnType<typeof applyReceivePack>>;
		try {
			result = await applyReceivePack(
				repo,
				parseReceivePackBody(
					concatBuffers(
						pktLine(`${parentOid} ${commitOid} refs/heads/main\n`),
						new TextEncoder().encode("0000"),
						packfile,
					),
				),
				{ defaultBranch: "main", repack: { threshold: 4 } },
				{
					step: (label, fn) => {
						repacking = label === "repack";
						return fn();
					},
					onWarn: (message) => warnings.push(message),
				},
			);
		} finally {
			spy.mockRestore();
		}

		// The refs moved and the response reports them accepted; the failure is
		// only a warning the caller can surface.
		expect(result.results).toEqual([{ refName: "refs/heads/main", ok: true }]);
		expect(result.unpackError).toBeUndefined();
		expect(result.stalePackPaths).toEqual([]);
		expect(await git.resolveRef({ ...repo, ref: "refs/heads/main" })).toBe(
			commitOid,
		);
		expect(warnings).toContain("repack after push failed (non-fatal)");
	});

	it("builds a report-status response from receivePackResponse", () => {
		const result = receivePackResponse([
			{ refName: "refs/heads/main", ok: true },
			{ refName: "refs/heads/bad", ok: false, reason: "invalid ref name" },
		]);
		const text = new TextDecoder().decode(result.body);
		expect(text).toContain("unpack ok");
		expect(text).toContain("ok refs/heads/main");
		expect(text).toContain("ng refs/heads/bad invalid ref name");
	});
});

function concatBuffers(...parts: Uint8Array[]): Uint8Array {
	let total = 0;
	for (const p of parts) total += p.length;
	const out = new Uint8Array(total);
	let offset = 0;
	for (const p of parts) {
		out.set(p, offset);
		offset += p.length;
	}
	return out;
}

describe("receive-pack — protocol edge cases", () => {
	async function initRepo(): Promise<Repo> {
		const repo = makeRepo();
		await git.init({
			...repo,
			dir: repo.gitdir,
			bare: true,
			defaultBranch: "main",
		});
		return repo;
	}

	function body(commands: string[], pack?: Uint8Array): Uint8Array {
		return concatBuffers(
			...commands.map((command) => pktLine(command)),
			new TextEncoder().encode("0000"),
			...(pack ? [pack] : []),
		);
	}

	it("parses the client's capabilities and drops commands with malformed oids", () => {
		const parsed = parseReceivePackBody(
			body([
				`${ZERO_OID} ${"a".repeat(40)} refs/heads/main\0report-status side-band-64k\n`,
				`${ZERO_OID} not-an-oid refs/heads/bad\n`,
			]),
		);
		expect(parsed.capabilities).toEqual(["report-status", "side-band-64k"]);
		expect(parsed.refUpdates.map((u) => u.refName)).toEqual([
			"refs/heads/main",
		]);
	});

	it("frames the report in side-band-64k when the client asked for it", () => {
		const response = receivePackResponse(
			[{ refName: "refs/heads/main", ok: true }],
			{
				capabilities: ["report-status", "side-band-64k"],
			},
		);
		const bytes = response.body;
		expect(bytes[4]).toBe(1);
		const inner = new TextDecoder().decode(bytes.subarray(5));
		expect(inner).toContain("unpack ok");
		expect(inner).toContain("ok refs/heads/main");
	});

	it("sends no report when the client didn't ask for report-status", () => {
		const response = receivePackResponse(
			[{ refName: "refs/heads/main", ok: true }],
			{
				capabilities: [],
			},
		);
		expect(response.body.length).toBe(0);
	});

	it("reports an unindexable pack as an unpack error, not a crash", async () => {
		const repo = await initRepo();
		const garbage = new TextEncoder().encode("PACK this is not a pack");
		const outcome = await applyReceivePack(
			repo,
			parseReceivePackBody(
				body([`${ZERO_OID} ${"b".repeat(40)} refs/heads/main\n`], garbage),
			),
			{ defaultBranch: "main", repack: false },
		);
		expect(outcome.unpackError).toBe("index-pack failed");
		expect(outcome.results).toEqual([
			{ refName: "refs/heads/main", ok: false, reason: "unpacker error" },
		]);
	});

	it("refuses a branch pointing at a non-commit", async () => {
		const repo = await initRepo();
		const staging = await initRepo();
		const { packfile, commitOid } = await buildPushPack(
			staging,
			undefined,
			"c",
		);
		const { commit } = await git.readCommit({ ...staging, oid: commitOid });
		const outcome = await applyReceivePack(
			repo,
			parseReceivePackBody(
				body(
					[
						`${ZERO_OID} ${commitOid} refs/heads/main\n`,
						`${ZERO_OID} ${commit.tree} refs/heads/tree-branch\n`,
					],
					packfile,
				),
			),
			{ defaultBranch: "main", repack: false },
		);
		expect(outcome.results[0]).toEqual({
			refName: "refs/heads/main",
			ok: true,
		});
		expect(outcome.results[1]).toMatchObject({ ok: false });
		expect(outcome.results[1]?.reason).toContain("must point at a commit");
	});

	it("refuses to delete the branch HEAD points to", async () => {
		const repo = makeRepo();
		await git.init({
			...repo,
			dir: repo.gitdir,
			bare: true,
			defaultBranch: "main",
		});
		const tip = await commitFilesToBare(repo, {
			branch: "main",
			message: "m\n",
			author,
			files: [{ path: "f", content: "f\n" }],
		});
		const outcome = await applyReceivePack(
			repo,
			parseReceivePackBody(body([`${tip} ${ZERO_OID} refs/heads/main\n`])),
			{ defaultBranch: "main", repack: false },
		);
		expect(outcome.results[0]?.reason).toBe(
			"deletion of the current branch prohibited",
		);
		expect(await git.resolveRef({ ...repo, ref: "refs/heads/main" })).toBe(tip);
	});

	it("rejects a push when the ref read fails, instead of force-overwriting the ref", async () => {
		const repo = makeRepo();
		await git.init({
			...repo,
			dir: repo.gitdir,
			bare: true,
			defaultBranch: "main",
		});
		const tip = await commitFilesToBare(repo, {
			branch: "main",
			message: "first\n",
			author,
			files: [{ path: "file.txt", content: "first\n" }],
		});

		const staging = await initRepo();
		const { packfile, commitOid } = await buildPushPack(staging, tip, "second");

		// The client believes main is still unborn (oldOid = 0000…) and sends a
		// "create" command. The server's ref read fails, so without the fix the
		// CAS resolves to ZERO_OID, passes, and `force: true` in applyRefUpdates
		// overwrites main — making the first writer's commits unreachable.
		const realResolveRef = git.resolveRef;
		const spy = vi
			.spyOn(git, "resolveRef")
			.mockImplementation((args) =>
				args.ref === "refs/heads/main"
					? Promise.reject(new Error("storage read failed"))
					: realResolveRef(args),
			);
		try {
			await expect(
				applyReceivePack(
					repo,
					parseReceivePackBody(
						body([`${ZERO_OID} ${commitOid} refs/heads/main\n`], packfile),
					),
					{ defaultBranch: "main", repack: false },
				),
			).rejects.toThrow("storage read failed");
		} finally {
			spy.mockRestore();
		}

		expect(await git.resolveRef({ ...repo, ref: "refs/heads/main" })).toBe(tip);
	});

	it("rejects a push that would delete the default branch when the HEAD read fails", async () => {
		const repo = makeRepo();
		await git.init({
			...repo,
			dir: repo.gitdir,
			bare: true,
			defaultBranch: "main",
		});
		const tip = await commitFilesToBare(repo, {
			branch: "main",
			message: "m\n",
			author,
			files: [{ path: "f", content: "f\n" }],
		});

		// A failed HEAD read must not be read as "detached, so nothing to
		// protect": that lets this deletion through and leaves the repository
		// with no default branch.
		const spy = vi
			.spyOn(git, "currentBranch")
			.mockRejectedValue(new Error("storage read failed"));
		try {
			await expect(
				applyReceivePack(
					repo,
					parseReceivePackBody(body([`${tip} ${ZERO_OID} refs/heads/main\n`])),
					{ defaultBranch: "main", repack: false },
				),
			).rejects.toThrow("storage read failed");
		} finally {
			spy.mockRestore();
		}

		expect(await git.resolveRef({ ...repo, ref: "refs/heads/main" })).toBe(tip);
	});

	it("still allows deleting a branch when HEAD is genuinely detached", async () => {
		const repo = makeRepo();
		await git.init({
			...repo,
			dir: repo.gitdir,
			bare: true,
			defaultBranch: "main",
		});
		const tip = await commitFilesToBare(repo, {
			branch: "main",
			message: "m\n",
			author,
			files: [{ path: "f", content: "f\n" }],
		});
		await git.writeRef({ ...repo, ref: "HEAD", value: tip, force: true });

		const outcome = await applyReceivePack(
			repo,
			parseReceivePackBody(body([`${tip} ${ZERO_OID} refs/heads/main\n`])),
			{ defaultBranch: "main", repack: false },
		);

		expect(outcome.results).toEqual([{ refName: "refs/heads/main", ok: true }]);
		await expect(
			git.resolveRef({ ...repo, ref: "refs/heads/main" }),
		).rejects.toThrow();
	});

	it("rejects a push when deleting the ref fails, instead of reporting success", async () => {
		const repo = await initRepo();
		const tip = await commitFilesToBare(repo, {
			branch: "doomed",
			message: "m\n",
			author,
			files: [{ path: "f", content: "f\n" }],
		});

		const spy = vi
			.spyOn(git, "deleteRef")
			.mockRejectedValue(new Error("storage write failed"));
		try {
			await expect(
				applyReceivePack(
					repo,
					parseReceivePackBody(
						body([`${tip} ${ZERO_OID} refs/heads/doomed\n`]),
					),
					{ defaultBranch: "main", repack: false },
				),
			).rejects.toThrow("storage write failed");
		} finally {
			spy.mockRestore();
		}

		expect(await git.resolveRef({ ...repo, ref: "refs/heads/doomed" })).toBe(
			tip,
		);
	});

	it("rejects a push when the init probe fails, instead of treating it as uninitialized", async () => {
		const repo = await initRepo();
		const fsp = rawFs(repo);
		const stat = fsp.stat.bind(fsp);
		const spy = vi
			.spyOn(fsp, "stat")
			.mockImplementation((path) =>
				path.endsWith("/HEAD")
					? Promise.reject(new Error("storage read failed"))
					: stat(path),
			);
		try {
			await expect(
				applyReceivePack(
					repo,
					{ refUpdates: [], packData: new Uint8Array() },
					{ defaultBranch: "main", repack: false },
				),
			).rejects.toThrow("storage read failed");
		} finally {
			spy.mockRestore();
		}
	});

	it("rejects two commands for the same ref", async () => {
		const repo = await initRepo();
		const staging = await initRepo();
		const { packfile, commitOid } = await buildPushPack(
			staging,
			undefined,
			"c",
		);
		const outcome = await applyReceivePack(
			repo,
			parseReceivePackBody(
				body(
					[
						`${ZERO_OID} ${commitOid} refs/heads/x\n`,
						`${ZERO_OID} ${commitOid} refs/heads/x\n`,
					],
					packfile,
				),
			),
			{ defaultBranch: "main", repack: false },
		);
		expect(outcome.results[1]).toEqual({
			refName: "refs/heads/x",
			ok: false,
			reason: "duplicate ref update",
		});
	});

	it("names the stored pack by its checksum", async () => {
		const repo = await initRepo();
		const staging = await initRepo();
		const { packfile, commitOid } = await buildPushPack(
			staging,
			undefined,
			"c",
		);
		await applyReceivePack(
			repo,
			parseReceivePackBody(
				body([`${ZERO_OID} ${commitOid} refs/heads/main\n`], packfile),
			),
			{ defaultBranch: "main", repack: false },
		);
		const names = await rawFs(repo).readdir("git/objects/pack");
		expect(names.some((n) => /^pack-[0-9a-f]{40}\.pack$/.test(n))).toBe(true);
	});

	it("leaves exactly the incoming pack after a successful push", async () => {
		const repo = await initRepo();
		const staging = await initRepo();
		const { packfile, commitOid } = await buildPushPack(
			staging,
			undefined,
			"c",
		);

		const outcome = await applyReceivePack(
			repo,
			parseReceivePackBody(
				body([`${ZERO_OID} ${commitOid} refs/heads/main\n`], packfile),
			),
			{ defaultBranch: "main", repack: false },
		);

		expect(outcome.results).toEqual([{ refName: "refs/heads/main", ok: true }]);
		const names = (
			await rawFs(repo)
				.readdir("git/objects/pack")
				.catch(() => [])
		).sort();
		expect(names).toHaveLength(2);
		expect(names[0]).toMatch(/^pack-[0-9a-f]{40}\.idx$/);
		expect(names[1]).toMatch(/^pack-[0-9a-f]{40}\.pack$/);
		expect(names[0]?.replace(/\.idx$/, "")).toBe(
			names[1]?.replace(/\.pack$/, ""),
		);
	});

	it("leaves no pack behind when every ref update fails", async () => {
		const repo = await initRepo();
		const packDir = "git/objects/pack";

		// One accepted push first, so the assertion also covers the guarantee
		// that cleanup never touches a pack that was already stored.
		const staging = await initRepo();
		const first = await buildPushPack(staging, undefined, "first");
		await applyReceivePack(
			repo,
			parseReceivePackBody(
				body(
					[`${ZERO_OID} ${first.commitOid} refs/heads/main\n`],
					first.packfile,
				),
			),
			{ defaultBranch: "main", repack: false },
		);
		const before = (
			await rawFs(repo)
				.readdir(packDir)
				.catch(() => [])
		).sort();
		expect(before).toHaveLength(2);

		// A push that passes the CAS preflight but fails the ref-application
		// checks: refs/heads/bad is pointed at a tree, not a commit. Its pack
		// is indexed first (objects land before any ref names them), so the
		// whole push must be undone by unlinking it.
		const second = await buildPushPack(staging, first.commitOid, "second");
		const { commit } = await git.readCommit({
			...staging,
			oid: second.commitOid,
		});
		const outcome = await applyReceivePack(
			repo,
			parseReceivePackBody(
				body([`${ZERO_OID} ${commit.tree} refs/heads/bad\n`], second.packfile),
			),
			{ defaultBranch: "main", repack: false },
		);

		expect(outcome.results).toEqual([
			{
				refName: "refs/heads/bad",
				ok: false,
				reason: "branch must point at a commit, not a tree",
			},
		]);
		expect(
			(
				await rawFs(repo)
					.readdir(packDir)
					.catch(() => [])
			).sort(),
		).toEqual(before);
	});
});
