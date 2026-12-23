import { describe, expect, it } from "vitest";
import { perfContext } from "../perf-log";
import RequestScopedAsyncLock from "../request-scoped-async-lock";

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((res) => {
		resolve = res;
	});
	return { promise, resolve };
}

describe("RequestScopedAsyncLock", () => {
	it("serializes operations for one key within a request", async () => {
		const lock = new RequestScopedAsyncLock({ maxPending: Infinity });
		const events: string[] = [];
		const gate = deferred<void>();
		await perfContext("request", async () => {
			const first = lock.acquire("refs/heads/main", async () => {
				events.push("first start");
				await gate.promise;
				events.push("first end");
			});
			const second = lock.acquire("refs/heads/main", () => {
				events.push("second");
			});
			await Promise.resolve();
			expect(events).toEqual(["first start"]);
			gate.resolve();
			await Promise.all([first, second]);
		});
		expect(events).toEqual(["first start", "first end", "second"]);
	});

	it("never makes one request wait on another request's lock", async () => {
		const lock = new RequestScopedAsyncLock({ maxPending: Infinity });
		const gate = deferred<void>();
		const first = perfContext("a", () =>
			lock.acquire("refs/heads/main", async () => {
				await gate.promise;
				return "a";
			}),
		);
		const second = perfContext("b", () =>
			lock.acquire("refs/heads/main", () => "b"),
		);
		await expect(second).resolves.toBe("b");
		gate.resolve();
		await expect(first).resolves.toBe("a");
	});

	it("runs once when the same key is passed twice", async () => {
		const lock = new RequestScopedAsyncLock();
		await perfContext("request", async () => {
			await expect(
				lock.acquire(["refs/heads/main", "refs/heads/main"], () => "ran"),
			).resolves.toBe("ran");
		});
	});

	it("releases the lock when the callback throws", async () => {
		const lock = new RequestScopedAsyncLock();
		await perfContext("request", async () => {
			await expect(
				lock.acquire("refs/heads/main", () => {
					throw new Error("boom");
				}),
			).rejects.toThrow("boom");
			await expect(
				lock.acquire("refs/heads/main", () => "after"),
			).resolves.toBe("after");
		});
	});
});
