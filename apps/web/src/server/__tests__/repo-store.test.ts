/**
 * @vitest-environment node
 *
 * RepoStoreCore over node:sqlite: refs/HEAD source of truth, generation
 * monotonicity, publish fence exclusivity, atomic CAS/commit, pack manifest
 * and limits, abort and alarm reaping.
 */
import { describe, expect, it, vi } from "vitest";
import { RepoStoreCore } from "../repo-store-core";

async function makeCore() {
	const { DatabaseSync } = await import("node:sqlite");
	const db = new DatabaseSync(":memory:");
	const deletedKeys: string[] = [];
	let alarmAt: number | null = null;
	const storage = {
		sql: {
			exec(query: string, ...bindings: unknown[]) {
				const statement = db.prepare(query);
				if (/^\s*(select|pragma|with)\b/i.test(query)) {
					const rows = statement.all(
						...(bindings as Array<
							string | number | null | bigint | Uint8Array
						>),
					);
					return { toArray: () => rows as never[] };
				}
				statement.run(
					...(bindings as Array<string | number | null | bigint | Uint8Array>),
				);
				return { toArray: () => [] as never[] };
			},
		},
		transactionSync<T>(fn: () => T): T {
			db.exec("BEGIN");
			try {
				const result = fn();
				db.exec("COMMIT");
				return result;
			} catch (error) {
				db.exec("ROLLBACK");
				throw error;
			}
		},
		setAlarm(time: number | Date): Promise<void> {
			alarmAt = time instanceof Date ? time.getTime() : time;
			return Promise.resolve();
		},
		getAlarm: () => Promise.resolve(alarmAt),
		deleteAlarm: () => {
			alarmAt = null;
			return Promise.resolve();
		},
	};
	const bucket = {
		async delete(keys: string | string[]) {
			deletedKeys.push(...(typeof keys === "string" ? [keys] : keys));
		},
	};
	const core = new RepoStoreCore(storage, bucket);
	return { core, storage, deletedKeys };
}

const A = "a".repeat(40);
const B = "b".repeat(40);
const ZERO = "0".repeat(40);

describe("RepoStoreCore refs and HEAD", () => {
	it("initializes HEAD to the default branch and resolves it after the first ref", async () => {
		const { core } = await makeCore();
		await core.init("repo", "main");
		expect(await core.snapshot("repo")).toMatchObject({
			initialized: true,
			head: { ref: "refs/heads/main", oid: null },
			refs: {},
		});
		await core.setRef("repo", "refs/heads/main", A);
		expect(await core.snapshot("repo")).toMatchObject({
			head: { ref: "refs/heads/main", oid: A },
			refs: { "refs/heads/main": A },
		});
		expect(await core.getRef("repo", "refs/heads/main")).toBe(A);
	});

	it("keeps repo and wiki refs in separate kinds of one DO", async () => {
		const { core } = await makeCore();
		await core.init("repo", "main");
		await core.init("wiki", "master");
		await core.setRef("repo", "refs/heads/main", A);
		await core.setRef("wiki", "refs/heads/master", B);
		expect((await core.snapshot("repo")).refs).toEqual({
			"refs/heads/main": A,
		});
		expect((await core.snapshot("wiki")).refs).toEqual({
			"refs/heads/master": B,
		});
		await core.deleteRef("wiki", "refs/heads/master");
		expect((await core.snapshot("repo")).refs).toEqual({
			"refs/heads/main": A,
		});
	});

	it("increments generation on ref and head writes and supports detached HEAD", async () => {
		const { core } = await makeCore();
		await core.init("repo", "main");
		const before = (await core.snapshot("repo")).generation;
		await core.setRef("repo", "refs/heads/topic", A);
		const afterSet = (await core.snapshot("repo")).generation;
		expect(afterSet).toBeGreaterThan(before);
		await core.deleteRef("repo", "refs/heads/topic");
		expect((await core.snapshot("repo")).generation).toBeGreaterThan(afterSet);
		await core.setHead("repo", { oid: A });
		expect((await core.snapshot("repo")).head).toEqual({
			ref: null,
			oid: A,
		});
		expect(await core.listRefs("repo", "refs/heads/")).toEqual([]);
	});

	it("deletes all state for a deleted repository", async () => {
		const { core } = await makeCore();
		await core.init("repo", "main");
		await core.setRef("repo", "refs/heads/main", A);
		await core.deleteAll();
		expect(await core.snapshot("repo")).toMatchObject({
			initialized: false,
			refs: {},
		});
	});
});

describe("RepoStoreCore publish fence and CAS", () => {
	it("allows one publish and rejects a concurrent beginPublish", async () => {
		const { core } = await makeCore();
		await core.init("repo", "main");
		const lease = await core.beginPublish("repo");
		await expect(core.beginPublish("repo")).rejects.toThrow(
			"A push is already in progress",
		);
		await core.abortPublish("repo", lease.token);
		const next = await core.beginPublish("repo");
		expect(next.token).not.toBe(lease.token);
	});

	it("lists every recorded pack with the refs, a push's own pending pack included", async () => {
		const { core } = await makeCore();
		await core.init("repo", "main");
		const committed = "repos/alice/blog/git/objects/pack/pack-a.pack";
		const pending = "repos/alice/blog/git/objects/pack/pack-b.pack";
		await core.recordPack("repo", { sha: A, key: committed, size: 1 });
		const lease = await core.beginPublish("repo");
		await core.recordPack("repo", { sha: B, key: pending, size: 1 });
		expect((await core.snapshot("repo")).packs).toEqual([committed, pending]);
		expect(await core.packKeys("repo")).toEqual([committed, pending]);

		await core.abortPublish("repo", lease.token);
		expect(await core.packKeys("repo")).toEqual([committed]);
		await core.deletePack("repo", committed);
		expect((await core.snapshot("repo")).packs).toEqual([]);
	});

	it("drops a recorded empty pack when it starts", async () => {
		const { core, storage } = await makeCore();
		await core.init("repo", "main");
		const empty = "029d08823bd8a8eab510ad6ac75c823cfd3ed31e";
		await core.recordPack("repo", {
			sha: empty,
			key: `repos/alice/blog/git/objects/pack/pack-${empty}.pack`,
		});
		const restarted = new RepoStoreCore(storage);
		expect((await restarted.snapshot("repo")).packs).toEqual([]);
	});

	it("commits ref updates, pack manifest and limits atomically", async () => {
		const { core } = await makeCore();
		await core.init("repo", "main");
		await core.setRef("repo", "refs/heads/main", A);
		const lease = await core.beginPublish("repo");
		const packKey = "repos/alice/blog/git/objects/pack/pack-a.pack";
		await core.recordPack("repo", {
			sha: "a".repeat(40),
			key: packKey,
			size: 100,
			objectCount: 5,
		});
		const commit = await core.commitPublish("repo", {
			token: lease.token,
			snapshotGeneration: lease.snapshotGeneration,
			updates: [
				{ refName: "refs/heads/main", oldOid: A, newOid: B },
				{ refName: "refs/tags/v1", oldOid: ZERO, newOid: A },
			],
			pack: {
				sha: "a".repeat(40),
				key: packKey,
				size: 100,
				objectCount: 5,
			},
		});
		expect(commit).toMatchObject({ ok: true });
		expect(commit.results).toEqual([
			{ refName: "refs/heads/main", ok: true },
			{ refName: "refs/tags/v1", ok: true },
		]);
		const snapshot = await core.snapshot("repo");
		expect(snapshot.refs).toEqual({
			"refs/heads/main": B,
			"refs/tags/v1": A,
		});
		expect(snapshot.head).toEqual({ ref: "refs/heads/main", oid: B });
		expect(await core.listPacks("repo")).toEqual([
			{
				sha: "a".repeat(40),
				key: packKey,
				size: 100,
				objectCount: 5,
				state: "committed",
			},
		]);
		// A stale writer holding the consumed token cannot commit again.
		const late = await core.commitPublish("repo", {
			token: lease.token,
			snapshotGeneration: lease.snapshotGeneration,
			updates: [{ refName: "refs/heads/main", oldOid: B, newOid: A }],
		});
		expect(late.ok).toBe(false);
		expect((await core.snapshot("repo")).refs["refs/heads/main"]).toBe(B);
	});

	it("rejects a stale snapshot generation and a CAS mismatch without moving refs", async () => {
		const { core } = await makeCore();
		await core.init("repo", "main");
		await core.setRef("repo", "refs/heads/main", A);
		const lease = await core.beginPublish("repo");
		const mismatch = await core.commitPublish("repo", {
			token: lease.token,
			snapshotGeneration: lease.snapshotGeneration,
			updates: [{ refName: "refs/heads/main", oldOid: B, newOid: A }],
		});
		expect(mismatch).toMatchObject({ ok: false });
		expect(mismatch.results[0]).toMatchObject({ ok: false });
		expect((await core.snapshot("repo")).refs["refs/heads/main"]).toBe(A);

		const stale = await core.commitPublish("repo", {
			token: lease.token,
			snapshotGeneration: lease.snapshotGeneration + 99,
			updates: [{ refName: "refs/heads/main", oldOid: A, newOid: B }],
		});
		expect(stale.ok).toBe(false);
		expect((await core.snapshot("repo")).refs["refs/heads/main"]).toBe(A);
	});

	it("refuses web ref writes while a push fence is held and drops pending packs on abort", async () => {
		const { core } = await makeCore();
		await core.init("repo", "main");
		const lease = await core.beginPublish("repo");
		await expect(core.setRef("repo", "refs/heads/main", A)).rejects.toThrow(
			"A push is in progress",
		);
		const key = "repos/a/b/git/objects/pack/pack-pending.pack";
		await core.recordPack("repo", {
			sha: "c".repeat(40),
			key,
			size: 10,
			objectCount: 1,
		});
		expect((await core.listPacks("repo"))[0]?.state).toBe("pending");
		await core.abortPublish("repo", lease.token);
		expect(await core.listPacks("repo")).toEqual([]);
		expect((await core.beginPublish("repo")).token).toBeTruthy();
	});
});

describe("RepoStoreCore alarm", () => {
	it("expires an abandoned fence and reaps its pending pack after the lease elapses", async () => {
		const { core, deletedKeys } = await makeCore();
		await core.init("repo", "main");
		const now = Date.now();
		const clock = vi.spyOn(Date, "now").mockReturnValue(now);
		try {
			const lease = await core.beginPublish("repo");
			const key = "repos/a/b/git/objects/pack/pack-stale.pack";
			await core.recordPack("repo", {
				sha: "d".repeat(40),
				key,
				size: 12,
				objectCount: 2,
			});
			clock.mockReturnValue(now + 61_000);
			await core.alarm();
			expect(await core.listPacks("repo")).toEqual([]);
			expect(deletedKeys).toContain(key);
			const next = await core.beginPublish("repo");
			expect(next.token).not.toBe(lease.token);
		} finally {
			clock.mockRestore();
		}
	});
});
