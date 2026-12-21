import git from "isomorphic-git";
import { describe, expect, it } from "vitest";
import { createGitFs, MemoryObjectStore } from "../src/index.js";
import {
	authorNow,
	commitFilesToBare,
	countAheadBehind,
	type Repo,
} from "../src/ops/index.js";

let clock = 1_700_000_000;
const author = () => ({
	...authorNow("Test", "test@example.com"),
	timestamp: clock++,
});

async function newRepo(): Promise<Repo> {
	const repo: Repo = {
		fs: createGitFs(new MemoryObjectStore()),
		gitdir: "repos/alice/blog/git",
		cache: {},
	};
	await git.init({
		...repo,
		dir: repo.gitdir,
		bare: true,
		defaultBranch: "main",
	});
	return repo;
}

async function commit(repo: Repo, branch: string, n: number): Promise<string> {
	let oid = "";
	for (let i = 0; i < n; i++) {
		oid = await commitFilesToBare(repo, {
			branch,
			message: `${branch} ${i}\n`,
			author: author(),
			files: [{ path: `${branch}-${i}.txt`, content: `${i}\n` }],
		});
	}
	return oid;
}

describe("countAheadBehind", () => {
	it("counts each side of a fork point", async () => {
		const repo = await newRepo();
		const fork = await commit(repo, "main", 3);
		await git.writeRef({ ...repo, ref: "refs/heads/topic", value: fork });
		const topic = await commit(repo, "topic", 2);
		const main = await commit(repo, "main", 4);
		expect(await countAheadBehind(repo, main, topic, { limit: 100 })).toEqual({
			ahead: 2,
			behind: 4,
			complete: true,
		});
		expect(await countAheadBehind(repo, topic, main, { limit: 100 })).toEqual({
			ahead: 4,
			behind: 2,
			complete: true,
		});
	});

	it("is zero for the same commit and one-sided for an ancestor", async () => {
		const repo = await newRepo();
		const old = await commit(repo, "main", 2);
		const tip = await commit(repo, "main", 3);
		expect(await countAheadBehind(repo, tip, tip, { limit: 10 })).toEqual({
			ahead: 0,
			behind: 0,
			complete: true,
		});
		expect(await countAheadBehind(repo, old, tip, { limit: 100 })).toEqual({
			ahead: 3,
			behind: 0,
			complete: true,
		});
	});

	it("stops at its limit and says so", async () => {
		const repo = await newRepo();
		const fork = await commit(repo, "main", 1);
		await git.writeRef({ ...repo, ref: "refs/heads/topic", value: fork });
		const topic = await commit(repo, "topic", 20);
		const main = await commit(repo, "main", 20);
		const result = await countAheadBehind(repo, main, topic, { limit: 10 });
		expect(result.complete).toBe(false);
		expect(result.ahead + result.behind).toBeLessThan(40);
	});
});
