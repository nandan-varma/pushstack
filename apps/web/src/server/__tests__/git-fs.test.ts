import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../git-storage-naming", async (importOriginal) => ({
	...(await importOriginal<typeof import("../git-storage-naming")>()),
	getRepoGitStorageRoot: (owner: string, repo: string) =>
		`repos/${owner}/${repo}/git`,
	getRepoGitStoragePrefix: (owner: string, repo: string) =>
		`repos/${owner}/${repo}/git/`,
}));

const {
	detectLooseObjectsHint,
	gitFs,
	prefetchAllPacks,
	putStorageObject,
	registerRepoGitdir,
} = await import("../git-fs");

afterEach(() => {
	vi.restoreAllMocks();
});

describe("wrapper gitdir derivation", () => {
	it("detectLooseObjectsHint targets the repo's storage root", async () => {
		const spy = vi
			.spyOn(gitFs, "detectLooseObjects")
			.mockResolvedValue(undefined);
		await detectLooseObjectsHint("alice", "blog");
		expect(spy).toHaveBeenCalledWith("repos/alice/blog/git");
	});

	it("prefetchAllPacks targets the repo's storage root", async () => {
		const spy = vi.spyOn(gitFs, "prefetchPacks").mockResolvedValue(undefined);
		await prefetchAllPacks("alice", "blog");
		expect(spy).toHaveBeenCalledWith("repos/alice/blog/git");
	});
});

describe("registerRepoGitdir", () => {
	it("returns the gitdir, which stats as a directory, with packed-refs/shallow absent", async () => {
		expect(registerRepoGitdir("alice", "blog")).toBe("repos/alice/blog/git");
		await expect(
			gitFs.promises.readFile("repos/alice/blog/git/packed-refs"),
		).rejects.toMatchObject({ code: "ENOENT" });
		await expect(
			gitFs.promises.stat("repos/alice/blog/git/shallow"),
		).rejects.toMatchObject({ code: "ENOENT" });
		expect(
			(await gitFs.promises.stat("repos/alice/blog/git")).isDirectory(),
		).toBe(true);
	});

	it("does not treat a branch named packed-refs as absent", async () => {
		registerRepoGitdir("alice", "blog");
		// This path is legal and must reach the store (in memory here, since
		// R2 isn't configured in tests) rather than be answered as absent.
		const key = "repos/alice/blog/git/refs/heads/packed-refs";
		await putStorageObject(key, new TextEncoder().encode("abc\n"));
		await expect(gitFs.promises.readFile(key, "utf8")).resolves.toBe("abc\n");
	});
});

describe("store selection", () => {
	it("refuses to fall back to the in-memory store in production", async () => {
		vi.resetModules();
		vi.stubEnv("NODE_ENV", "production");
		try {
			const fresh = await import("../git-fs");
			await expect(
				fresh.gitFs.promises.readFile("repos/alice/blog/git/HEAD"),
			).rejects.toThrow(/STORAGE R2 binding is not configured/);
		} finally {
			vi.unstubAllEnvs();
		}
	});
});
