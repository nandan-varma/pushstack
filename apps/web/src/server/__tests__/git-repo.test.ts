import { beforeEach, describe, expect, it, vi } from "vitest";

const mockGit = vi.hoisted(() => ({
	default: {
		init: vi.fn(),
		setConfig: vi.fn(),
	},
}));
vi.mock("isomorphic-git", () => mockGit);

const mockGitFs = vi.hoisted(() => ({
	promises: { getRange: vi.fn() },
}));
const mockRegisterRepoGitdir = vi.hoisted(() =>
	vi.fn((owner: string, repo: string) => `repos/${owner}/${repo}/git`),
);
const mockRepoRefStore = vi.hoisted(() => ({
	init: vi.fn(),
	snapshot: vi.fn(),
}));
const mockInitRepoRefState = vi.hoisted(() => vi.fn());
vi.mock("../git-fs", () => ({
	gitFs: mockGitFs,
	registerRepoGitdir: mockRegisterRepoGitdir,
	deleteRepoStorage: vi.fn(),
	moveRepoStorage: vi.fn(),
	forkRepoGitStorage: vi.fn(),
	transferRepoStorage: vi.fn(),
}));
vi.mock("../git-ref-store", () => ({
	repoRefStore: vi.fn(() => mockRepoRefStore),
	initRepoRefState: mockInitRepoRefState,
	deleteRepoRefState: vi.fn(),
	forkRepoRefState: vi.fn(),
	moveRepoRefState: vi.fn(),
	transferRepoRefState: vi.fn(),
}));
vi.mock("git-fs-s3", async (importOriginal) => ({
	...(await importOriginal<typeof import("git-fs-s3")>()),
	createRefGitFs: vi.fn((base: unknown) => base),
}));

const GitManager = await import("../git-repo");

describe("git-repo", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	describe("repoFor", () => {
		it("returns gitFs wrapped with the repo RefStore, the registered gitdir, and a shared per-repo cache", async () => {
			const options = GitManager.repoFor("alice", "blog");
			// The packed-objects adapter wraps the filesystem; the raw one is gitFs's.
			expect(options.raw).toBe(mockGitFs.promises);
			// Refs are read from one snapshot of the repo's RefStore.
			mockRepoRefStore.snapshot.mockResolvedValue({
				initialized: true,
				generation: 1,
				head: { ref: "refs/heads/main", oid: "a".repeat(40) },
				refs: { "refs/heads/main": "a".repeat(40) },
			});
			expect(await options.refStore?.getRef("refs/heads/main")).toBe(
				"a".repeat(40),
			);
			expect(await options.refStore?.getRef("refs/heads/gone")).toBeNull();
			expect(mockRepoRefStore.snapshot).toHaveBeenCalledTimes(1);
			expect(options.gitdir).toBe("repos/alice/blog/git");
			expect(mockRegisterRepoGitdir).toHaveBeenCalledWith(
				"alice",
				"blog",
				"repo",
			);
			expect(GitManager.repoFor("alice", "blog").cache).toBe(options.cache);
		});

		it("gives the wiki its own gitdir, cache and wiki ref kind", () => {
			const options = GitManager.repoFor("alice", "blog", "wiki");
			expect(options.gitdir).toBe("repos/alice/blog/git");
			expect(mockRegisterRepoGitdir).toHaveBeenCalledWith(
				"alice",
				"blog",
				"wiki",
			);
			expect(options.cache).not.toBe(GitManager.repoFor("alice", "blog").cache);
		});

		it("gives different repos different caches", () => {
			expect(GitManager.repoFor("alice", "a").cache).not.toBe(
				GitManager.repoFor("alice", "b").cache,
			);
		});

		it("drops the shared cache after a push", () => {
			const before = GitManager.repoFor("alice", "c").cache;
			GitManager.afterRepositoryPush("alice", "c");
			expect(GitManager.repoFor("alice", "c").cache).not.toBe(before);
		});
	});

	describe("initBareRepo", () => {
		it("initializes refs/HEAD in the RepoStore Durable Object", async () => {
			await GitManager.initBareRepo("u123", "test-repo", "main");
			expect(mockInitRepoRefState).toHaveBeenCalledWith(
				"u123",
				"test-repo",
				"main",
				"repo",
			);
			expect(mockGit.default.init).not.toHaveBeenCalled();
		});

		it("supports wiki kind", async () => {
			await GitManager.initBareRepo("u123", "test-repo", "master", "wiki");
			expect(mockInitRepoRefState).toHaveBeenCalledWith(
				"u123",
				"test-repo",
				"master",
				"wiki",
			);
		});
	});
});
