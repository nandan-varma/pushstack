/**
 * Per-request lifecycle state shared by the Worker database wrapper and
 * after-response work. Kept separate from #/db so modules/tests that mock the
 * database module still get the real after-response tracker.
 */

import { waitUntil } from "cloudflare:workers";
import { AsyncLocalStorage } from "node:async_hooks";
import { logWarn } from "#/server/perf-log";

export interface RequestScope<T> {
	state: T;
	/** After-response promises that may still use this request's resources. */
	tasks: Set<Promise<unknown>>;
	closed: boolean;
	close: () => Promise<void>;
}

const requestScope = new AsyncLocalStorage<RequestScope<unknown>>();

export function activeRequestScope<T = unknown>(): RequestScope<T> | undefined {
	return requestScope.getStore() as RequestScope<T> | undefined;
}

export function runWithRequestScope<T, R>(
	scope: RequestScope<T>,
	run: () => R,
): R {
	return requestScope.run(scope as RequestScope<unknown>, run);
}

/**
 * Track an after-response task against the active Worker request so its
 * resources stay open until the task settles. Returns false outside a Worker
 * request scope (local pglite, Node dev/tests), where callers keep the
 * runtime's waitUntil behavior.
 */
export function trackAfterResponseTask(task: Promise<unknown>): boolean {
	const scope = activeRequestScope();
	if (!scope || scope.closed) return false;
	scope.tasks.add(task);
	// Mark the original promise handled immediately; the cleanup drain still
	// observes its rejection through Promise.allSettled and logs it.
	void task.catch(() => {});
	return true;
}

async function drainAfterResponseTasks(
	scope: RequestScope<unknown>,
): Promise<void> {
	while (scope.tasks.size > 0) {
		const pending = [...scope.tasks];
		scope.tasks.clear();
		const results = await Promise.allSettled(pending);
		for (const result of results) {
			if (result.status === "rejected") {
				logWarn("after-response", "After-response task failed", result.reason);
			}
		}
	}
}

async function closeScope(scope: RequestScope<unknown>): Promise<void> {
	if (scope.closed) return;
	scope.closed = true;
	try {
		await scope.close();
	} catch (error) {
		logWarn("request", "Failed to close request resources", error);
	}
}

export async function finishRequestScope<T>(
	scope: RequestScope<T>,
): Promise<void> {
	if (scope.tasks.size === 0) {
		await closeScope(scope);
		return;
	}
	const cleanup = (async () => {
		try {
			await drainAfterResponseTasks(scope);
		} finally {
			await closeScope(scope);
		}
	})();
	try {
		waitUntil(cleanup);
	} catch (error) {
		logWarn(
			"request",
			"Could not register request cleanup with waitUntil",
			error,
		);
		void cleanup;
	}
}
