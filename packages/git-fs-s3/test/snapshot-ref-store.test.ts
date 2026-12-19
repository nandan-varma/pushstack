import git from "isomorphic-git";
import { describe, expect, it } from "vitest";
import {
	createGitFs,
	createRefGitFs,
	MemoryObjectStore,
	type RefSnapshot,
	type RefStore,
	snapshotRefStore,
} from "../src/index.js";

/** An in-memory RefStore that counts calls per method. */
function countingRefStore(refs: Record<string, string>) {
	const calls: Record<string, number> = {};
	const count = (method: string) => {
		calls[method] = (calls[method] ?? 0) + 1;
	};
	let generation = 1;
	const store: RefStore = {
		snapshot: async (): Promise<RefSnapshot> => {
			count("snapshot");
			return {
				initialized: true,
				generation,
				head: { ref: "refs/heads/main", oid: refs["refs/heads/main"] ?? null },
				refs: { ...refs },
			};
		},
		init: async () => count("init"),
		getRef: async (name) => {
			count("getRef");
			return refs[name] ?? null;
		},
		listRefs: async (prefix) => {
			count("listRefs");
			return Object.entries(refs)
				.filter(([name]) => name.startsWith(prefix))
				.map(([name, oid]) => ({ name, oid }));
		},
		setRef: async (name, oid) => {
			count("setRef");
			refs[name] = oid;
			generation++;
		},
		deleteRef: async (name) => {
			count("deleteRef");
			delete refs[name];
			generation++;
		},
		setHead: async () => count("setHead"),
		beginPublish: async () => {
			count("beginPublish");
			return { token: "t", snapshotGeneration: generation, expiresAt: 0 };
		},
		commitPublish: async () => {
			count("commitPublish");
			return { ok: true, results: [] };
		},
		abortPublish: async () => count("abortPublish"),
	};
	return { store, calls };
}

const sha = (n: number) => n.toString(16).padStart(40, "0");

describe("snapshotRefStore", () => {
	it("serves isomorphic-git's per-ref reads from one snapshot", async () => {
		const refs: Record<string, string> = {};
		for (let i = 0; i < 20; i++) refs[`refs/heads/b${i}`] = sha(i + 1);
		refs["refs/heads/main"] = sha(99);
		const { store, calls } = countingRefStore(refs);
		const repo = {
			fs: createRefGitFs(
				createGitFs(new MemoryObjectStore()),
				"git",
				snapshotRefStore(store),
			),
			gitdir: "git",
		};

		const branches = await git.listBranches(repo);
		expect(branches).toHaveLength(21);
		const tips = await Promise.all(
			branches.map((ref) => git.resolveRef({ ...repo, ref })),
		);
		expect(tips).toContain(sha(5));
		expect(await git.currentBranch(repo)).toBe("main");
		expect(calls).toEqual({ snapshot: 1 });
	});

	it("reads back its own writes and refetches after taking a lease", async () => {
		const { store, calls } = countingRefStore({ "refs/heads/main": sha(1) });
		const refs = snapshotRefStore(store);

		expect(await refs.getRef("refs/heads/new")).toBeNull();
		await refs.setRef("refs/heads/new", sha(2));
		expect(await refs.getRef("refs/heads/new")).toBe(sha(2));
		await refs.deleteRef("refs/heads/new");
		expect(await refs.listRefs("refs/heads/")).toEqual([
			{ name: "refs/heads/main", oid: sha(1) },
		]);

		await store.setRef("refs/heads/elsewhere", sha(3));
		expect(await refs.getRef("refs/heads/elsewhere")).toBeNull();
		await refs.beginPublish();
		expect(await refs.getRef("refs/heads/elsewhere")).toBe(sha(3));
		expect(calls.snapshot).toBe(4);
	});

	it("retries a snapshot that failed", async () => {
		const { store } = countingRefStore({ "refs/heads/main": sha(1) });
		let failures = 1;
		const flaky: RefStore = {
			...store,
			snapshot: () =>
				failures-- > 0
					? Promise.reject(new Error("unavailable"))
					: store.snapshot(),
		};
		const refs = snapshotRefStore(flaky);
		await expect(refs.getRef("refs/heads/main")).rejects.toThrow("unavailable");
		expect(await refs.getRef("refs/heads/main")).toBe(sha(1));
	});
});
