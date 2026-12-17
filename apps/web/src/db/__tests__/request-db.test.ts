/**
 * @vitest-environment node
 *
 * Request-scoped pg pool lifecycle: every request gets its own pool, the pool
 * closes only after the handler and every after-response task queued for it
 * settle (including throwing/rejecting paths), and cleanup keeps working
 * through waitUntil after the response promise resolves.
 */
import { Pool } from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { afterResponse } from "../../server/after-response";
import * as perfLog from "../../server/perf-log";
import { env, setWaitUntilHandler } from "../../test/cloudflare-workers";
import { db, withRequestDatabase } from "../index";

function currentPool(): Pool {
	return (db as unknown as { $client: Pool }).$client;
}

let ended: Pool[];

beforeEach(() => {
	env.HYPERDRIVE = { connectionString: "postgresql://localhost:5432/test" };
	ended = [];
	vi.spyOn(Pool.prototype, "end").mockImplementation(async function (
		this: Pool,
	) {
		ended.push(this);
	});
	vi.spyOn(perfLog, "logWarn").mockImplementation(() => {});
	setWaitUntilHandler(null);
});

afterEach(() => {
	setWaitUntilHandler(null);
	vi.restoreAllMocks();
});

describe("withRequestDatabase", () => {
	it("closes the pool once after the handler and queued after-response work finish", async () => {
		const cleanup: Promise<unknown>[] = [];
		setWaitUntilHandler((task) => {
			cleanup.push(task);
		});
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let taskSawEnded: number | undefined;
		let handlerPool: Pool | undefined;

		const result = await withRequestDatabase(async () => {
			handlerPool = currentPool();
			await afterResponse(async () => {
				await gate;
				taskSawEnded = ended.length;
			});
			return "ok";
		});

		expect(result).toBe("ok");
		expect(handlerPool).toBeDefined();
		expect(ended).toHaveLength(0);
		expect(taskSawEnded).toBeUndefined();
		expect(cleanup).toHaveLength(1);

		release();
		const [outcome] = await Promise.allSettled(cleanup);
		expect(outcome?.status).toBe("fulfilled");
		expect(taskSawEnded).toBe(0);
		expect(ended).toEqual([handlerPool]);
	});

	it("closes the pool once when the handler throws", async () => {
		let handlerPool: Pool | undefined;

		await expect(
			withRequestDatabase(async () => {
				handlerPool = currentPool();
				throw new Error("handler failed");
			}),
		).rejects.toThrow("handler failed");

		expect(handlerPool).toBeDefined();
		expect(ended).toEqual([handlerPool]);
	});

	it("waits for queued after-response work before closing on a handler throw", async () => {
		const cleanup: Promise<unknown>[] = [];
		setWaitUntilHandler((task) => {
			cleanup.push(task);
		});
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let taskFinished = false;
		let handlerPool: Pool | undefined;

		await expect(
			withRequestDatabase(async () => {
				handlerPool = currentPool();
				await afterResponse(async () => {
					await gate;
					taskFinished = true;
				});
				throw new Error("handler failed");
			}),
		).rejects.toThrow("handler failed");

		expect(ended).toHaveLength(0);
		expect(taskFinished).toBe(false);
		expect(cleanup).toHaveLength(1);

		release();
		await Promise.allSettled(cleanup);
		expect(taskFinished).toBe(true);
		expect(ended).toEqual([handlerPool]);
	});

	it("closes the pool when a queued after-response task rejects", async () => {
		const cleanup: Promise<unknown>[] = [];
		setWaitUntilHandler((task) => {
			cleanup.push(task);
		});
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let handlerPool: Pool | undefined;

		await expect(
			withRequestDatabase(async () => {
				handlerPool = currentPool();
				await afterResponse(async () => {
					await gate;
					throw new Error("background failed");
				});
				return "ok";
			}),
		).resolves.toBe("ok");

		expect(ended).toHaveLength(0);
		expect(cleanup).toHaveLength(1);

		release();
		const [outcome] = await Promise.allSettled(cleanup);
		expect(outcome?.status).toBe("fulfilled");
		expect(ended).toEqual([handlerPool]);
		expect(perfLog.logWarn).toHaveBeenCalledWith(
			"after-response",
			"After-response task failed",
			expect.any(Error),
		);
	});

	it("uses a separate pool per concurrent request and closes each once", async () => {
		let releaseA!: () => void;
		const gateA = new Promise<void>((resolve) => {
			releaseA = resolve;
		});
		let poolA: Pool | undefined;
		let poolB: Pool | undefined;

		const first = withRequestDatabase(async () => {
			poolA = currentPool();
			await gateA;
			return "a";
		});
		const second = withRequestDatabase(async () => {
			poolB = currentPool();
			return "b";
		});

		await expect(second).resolves.toBe("b");
		expect(poolA).toBeDefined();
		expect(poolB).toBeDefined();
		expect(poolA).not.toBe(poolB);
		expect(ended).toEqual([poolB]);

		releaseA();
		await expect(first).resolves.toBe("a");
		expect(ended).toHaveLength(2);
		expect(ended).toContain(poolA);
		expect(ended).toContain(poolB);
		expect(ended.filter((pool) => pool === poolA)).toHaveLength(1);
		expect(ended.filter((pool) => pool === poolB)).toHaveLength(1);
	});
});
