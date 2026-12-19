/**
 * @vitest-environment node
 *
 * The R2 round-trip budget for repeated reads.
 *
 * R2 is the only object store and Worker isolates have a small memory budget,
 * so cache only immutable object bytes (refs/live in the RepoStore DO and
 * object listings are never cached). The perf tree's own counts are the
 * evidence: repeated reads must reuse cached immutable bytes and stay bounded,
 * so a change that reads whole objects per call fails here instead of in
 * production.
 *
 * Counts are per test file: vitest runs each file in its own worker, so the
 * caches start empty and the numbers are deterministic.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";

// These tests read the perf tree, which tests otherwise keep quiet.
vi.hoisted(() => {
	process.env.PUSHSTACK_PERF_LOG = "1";
});

vi.mock("#/db", async () => ({
	db: await (await import("../../test/d1-db")).createTestDb(),
}));
vi.mock("@tanstack/react-start", () => import("../../test/server-test-utils"));
vi.mock(
	"#/server/session",
	async () => (await import("../../test/app-harness")).sessionModule,
);

const { createUsers, signIn } = await import("../../test/app-harness");
const files = await import("../files");
const repositories = await import("../repositories");
const { perfContext, recentPerfTrees } = await import("../perf-log");

const users = await createUsers("owner");
let repoId: number;

const tally = async (fn: () => Promise<unknown>) => {
	await perfContext("budget", fn);
	const header = recentPerfTrees()[0] ?? "";
	const r2 = /r2 (\d+) calls/.exec(header);
	const cache = /cache (\d+) hit (\d+) miss/.exec(header);
	// The guard reads the perf tree, so if perf logging is ever off under test
	// this fails loudly rather than passing vacuously.
	expect(r2, `no r2 tally in: ${header}`).not.toBeNull();
	expect(cache, `no cache tally in: ${header}`).not.toBeNull();
	return {
		r2Calls: Number(r2?.[1]),
		hits: Number(cache?.[1]),
		misses: Number(cache?.[2]),
	};
};

beforeAll(async () => {
	signIn(users.owner);
	const repo = await repositories.createRepository({
		data: { name: "budget" },
	});
	repoId = repo.id;
	await files.uploadFile({
		data: {
			repoId,
			branchName: "main",
			path: "a.txt",
			content: btoa("hello"),
			commitMessage: "add a",
		},
	});
});

describe("R2 round trips", () => {
	it("serves a repeated history read without touching object storage", async () => {
		const read = () =>
			files.getCommits({ data: { repoId, branchName: "main" } });

		const first = await tally(read);
		const second = await tally(read);
		// Refs come from the RepoStore DO and object listings are never cached;
		// a repeated history read must still stay inside a tiny R2 ceiling.
		expect(second.r2Calls).toBeLessThanOrEqual(2);
		expect(second.r2Calls).toBeLessThanOrEqual(first.r2Calls);
	});

	it("serves a repeated file read without touching object storage", async () => {
		const read = () =>
			files.getFile({
				data: { repoId, branchName: "main", path: "a.txt" },
			});

		const first = await tally(read);
		// A ceiling against a per-call explosion, not a fingerprint of today's
		// object layout.
		expect(first.r2Calls).toBeLessThanOrEqual(20);

		const second = await tally(read);
		expect(second.r2Calls).toBeLessThanOrEqual(8);
		expect(second.r2Calls).toBeLessThanOrEqual(first.r2Calls);
		expect(second.hits).toBeGreaterThan(0);
	});
});

describe("RepoStore round trips", () => {
	const rpcs = (tree: string) =>
		tree.split("\n").filter((line) => line.includes("· RepoStore ")).length;
	const packLists = (tree: string) =>
		tree.split("\n").filter((line) => /R2 LIST \S*objects\/pack\//.test(line))
			.length;

	it("reads every ref a request needs from one snapshot", async () => {
		for (let i = 0; i < 12; i++) {
			await files.createBranch({ data: { repoId, name: `b${i}` } });
		}
		await perfContext("budget", async () => {
			const branches = await files.getBranches({ data: { repoId } });
			expect(branches).toHaveLength(13);
			await files.getCommits({ data: { repoId, branchName: "b3" } });
			await files.getFile({
				data: { repoId, branchName: "b7", path: "a.txt" },
			});
		});
		const tree = recentPerfTrees()[0] ?? "";
		expect(rpcs(tree), tree).toBe(1);
		expect(packLists(tree), tree).toBeLessThanOrEqual(1);
	});

	it("reads back the request's own ref writes", async () => {
		await perfContext("budget", async () => {
			expect(
				(await files.getBranches({ data: { repoId } })).map((b) => b.name),
			).not.toContain("later");
			await files.createBranch({ data: { repoId, name: "later" } });
			expect(
				(await files.getBranches({ data: { repoId } })).map((b) => b.name),
			).toContain("later");
		});
	});
});
