import git from "isomorphic-git";
import { describe, expect, it } from "vitest";
import { rawFs } from "../src/http/types.js";
import {
	createGitFs,
	createPackedObjectsRepo,
	createRefGitFs,
	MemoryObjectStore,
	type RefSnapshot,
	type RefStore,
	snapshotRefStore,
} from "../src/index.js";
import { type Repo, withPackedWrites } from "../src/ops/index.js";

const gitdir = "git";
const packDir = `${gitdir}/objects/pack`;

/** A RefStore with a pack manifest, counting snapshot and manifest reads. */
function manifestRefStore() {
	const packs = new Map<string, { size?: number; objectCount?: number }>();
	const calls = { snapshot: 0, packKeys: 0 };
	const store: RefStore = {
		snapshot: async (): Promise<RefSnapshot> => {
			calls.snapshot++;
			return {
				initialized: true,
				generation: 1,
				head: { ref: "refs/heads/main", oid: null },
				refs: {},
				packs: [...packs.keys()].sort(),
			};
		},
		init: async () => {},
		getRef: async () => null,
		listRefs: async () => [],
		setRef: async () => {},
		deleteRef: async () => {},
		setHead: async () => {},
		beginPublish: async () => ({
			token: "t",
			snapshotGeneration: 1,
			expiresAt: 0,
		}),
		commitPublish: async () => ({ ok: true, results: [] }),
		abortPublish: async () => {},
		recordPack: async ({ key, size, objectCount }) => {
			packs.set(key, { size, objectCount });
		},
		deletePack: async (key) => {
			packs.delete(key);
		},
		packKeys: async () => {
			calls.packKeys++;
			return [...packs.keys()].sort();
		},
	};
	return { store, packs, calls };
}

/** An object store that counts LISTs of the pack directory. */
function countingStore() {
	const store = new MemoryObjectStore();
	const counts = { packLists: 0 };
	const list = store.list.bind(store);
	store.list = (prefix, options) => {
		if (prefix.startsWith(packDir)) counts.packLists++;
		return list(prefix, options);
	};
	return { store, counts };
}

function handle(objects: MemoryObjectStore, refStore: RefStore): Repo {
	const snapshot = snapshotRefStore(refStore);
	return createPackedObjectsRepo({
		fs: createRefGitFs(createGitFs(objects), gitdir, snapshot),
		gitdir,
		refStore: snapshot,
	});
}

async function writeBlob(repo: Repo, text: string): Promise<string> {
	return withPackedWrites(repo, (packed) =>
		git.writeBlob({ ...packed, blob: new TextEncoder().encode(text) }),
	);
}

async function readText(repo: Repo, oid: string): Promise<string> {
	const { blob } = await git.readBlob({ ...repo, oid });
	return new TextDecoder().decode(blob);
}

describe("pack manifest", () => {
	it("records each pack with its size and count once its index exists", async () => {
		const { store: objects } = countingStore();
		const { store, packs } = manifestRefStore();
		await writeBlob(handle(objects, store), "hello");

		expect(packs.size).toBe(1);
		const [key, info] = [...packs][0] ?? [];
		expect(key).toMatch(/^git\/objects\/pack\/pack-[0-9a-f]{40}\.pack$/);
		expect(info?.size).toBe((await objects.head(key ?? ""))?.size);
		expect(info?.objectCount).toBe(1);
	});

	it("reads packed objects without listing the object store", async () => {
		const { store: objects, counts } = countingStore();
		const { store, calls } = manifestRefStore();
		const oid = await writeBlob(handle(objects, store), "hello");
		counts.packLists = 0;
		calls.snapshot = 0;
		calls.packKeys = 0;

		expect(await readText(handle(objects, store), oid)).toBe("hello");
		expect(counts.packLists).toBe(0);
		expect(calls).toEqual({ snapshot: 1, packKeys: 0 });
	});

	it("asks the manifest again after its own write", async () => {
		const { store: objects, counts } = countingStore();
		const { store, calls } = manifestRefStore();
		const first = await writeBlob(handle(objects, store), "one");
		const repo = handle(objects, store);
		expect(await readText(repo, first)).toBe("one");

		const second = await writeBlob(repo, "two");
		expect(await readText(repo, second)).toBe("two");
		expect(calls.packKeys).toBeGreaterThan(0);
		expect(counts.packLists).toBe(0);
	});

	it("drops a pack when either of its files is removed", async () => {
		const { store: objects } = countingStore();
		const { store, packs } = manifestRefStore();
		const repo = handle(objects, store);
		await writeBlob(repo, "a");
		const [key = ""] = [...packs.keys()];
		await rawFs(repo).unlink(key.replace(/\.pack$/, ".idx"));
		expect(packs.size).toBe(0);

		await writeBlob(repo, "b");
		const [other = ""] = [...packs.keys()];
		await rawFs(repo).unlink(other);
		expect(packs.size).toBe(0);
	});
});
