/**
 * Node/Vitest stand-in for the Workers `cloudflare:workers` module (aliased in
 * vitest.config.ts). Each rate-limit policy gets a real fixed-window fake
 * binding so tests exercise the same success/failure contract as workerd.
 */
import {
	RATE_LIMIT_POLICIES,
	type RateLimitPolicy,
} from "#/server/rate-limit-config";

export interface TestRateLimitBinding {
	type: "rate-limit";
	namespace: string;
	limitValue: number;
	period: 10 | 60;
	calls: Array<{ key: string; delta: number }>;
	failWith: Error | null;
	limit(options: {
		key: string;
		delta?: number;
	}): Promise<{ success: boolean }>;
	reset(): void;
}

interface Counter {
	windowStartMs: number;
	count: number;
}

function createBinding(policy: RateLimitPolicy): TestRateLimitBinding {
	const counters = new Map<string, Counter>();
	const binding: TestRateLimitBinding = {
		type: "rate-limit",
		namespace: policy.namespace,
		limitValue: policy.limit,
		period: policy.period,
		calls: [],
		failWith: null,
		reset() {
			counters.clear();
			binding.calls.length = 0;
			binding.failWith = null;
		},
		async limit(options) {
			const delta = options.delta ?? 1;
			binding.calls.push({ key: options.key, delta });
			if (binding.failWith) throw binding.failWith;
			if (!enforce) return { success: true };
			const now = Date.now();
			const periodMs = binding.period * 1000;
			let counter = counters.get(options.key);
			if (!counter || now - counter.windowStartMs >= periodMs) {
				counter = { windowStartMs: now, count: 0 };
				counters.set(options.key, counter);
			}
			counter.count += delta;
			return { success: counter.count <= binding.limitValue };
		},
	};
	return binding;
}

const bindings = new Map<string, TestRateLimitBinding>();
export const env: Record<string, unknown> = {};

// Unrelated tests share anonymous IPs and are about other behavior, so limits
// only refuse when a rate-limit test opts in. Counters, calls and failure
// injection are still recorded either way.
let enforce = false;

export function enforceRateLimits(): void {
	enforce = true;
}

for (const rawPolicy of Object.values(RATE_LIMIT_POLICIES)) {
	const policy = rawPolicy as RateLimitPolicy;
	const binding = createBinding(policy);
	bindings.set(policy.binding, binding);
	env[policy.binding] = binding;
}

export function getTestRateLimitBinding(name: string): TestRateLimitBinding {
	const binding = bindings.get(name);
	if (!binding) throw new Error(`No test rate limit binding named ${name}`);
	return binding;
}

/** Forget every fake binding's counters, calls and failure injection. */
export function resetRateLimiters(): void {
	enforce = false;
	for (const binding of bindings.values()) binding.reset();
}

type WaitUntilHandler = (task: Promise<unknown>) => unknown;
let waitUntilHandler: WaitUntilHandler | null = null;

export function waitUntil(task: Promise<unknown>): unknown {
	if (waitUntilHandler) return waitUntilHandler(task);
	// Node tests have no request context to keep alive: awaiting this promise
	// runs the task inline, matching the app's dev behavior.
	return task;
}

export function setWaitUntilHandler(handler: WaitUntilHandler | null): void {
	waitUntilHandler = handler;
}

/** Minimal DurableObject base for Node/Vitest imports of DO classes. */
export class DurableObject {
	constructor(
		protected ctx: unknown,
		protected env: unknown,
	) {}
}

interface NodeRepoStoreStub {
	[k: string]: (...args: unknown[]) => Promise<unknown>;
}

const nodeRepoStores = new Map<string, NodeRepoStoreStub>();

async function createNodeSqlStorage() {
	const { DatabaseSync } = await import("node:sqlite");
	const db = new DatabaseSync(":memory:");
	let alarmAt: number | null = null;
	return {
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
				return { toArray: () => [] };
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
		getAlarm(): Promise<number | null> {
			return Promise.resolve(alarmAt);
		},
		deleteAlarm(): Promise<void> {
			alarmAt = null;
			return Promise.resolve();
		},
	};
}

function getNodeRepoStore(name: string): NodeRepoStoreStub {
	const existing = nodeRepoStores.get(name);
	if (existing) return existing;
	const corePromise = (async () => {
		const storage = await createNodeSqlStorage();
		const { RepoStoreCore } = await import("../server/repo-store-core");
		return new RepoStoreCore(storage);
	})();
	const stub: NodeRepoStoreStub = new Proxy(
		{},
		{
			get:
				(_target, property: string) =>
				(...args: unknown[]) =>
					corePromise.then((core) =>
						(
							core as unknown as Record<
								string,
								(...a: unknown[]) => Promise<unknown>
							>
						)[property]!(...args),
					),
		},
	);
	nodeRepoStores.set(name, stub);
	return stub;
}

/** Node stand-in for the configured exports.RepoStore namespace. */
export const exports = {
	RepoStore: {
		getByName(name: string): NodeRepoStoreStub {
			return getNodeRepoStore(name);
		},
	},
};
