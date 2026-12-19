import { Blob as NodeBlob } from "node:buffer";
/**
 * Node/Vitest stand-in for the Workers `cloudflare:workers` module (aliased in
 * vitest.config.ts). Each rate-limit policy gets a real fixed-window fake
 * binding so tests exercise the same success/failure contract as workerd.
 */
import {
	RATE_LIMIT_POLICIES,
	type RateLimitPolicy,
} from "#/server/rate-limit-config";
import type { ReleaseMultipartUpload } from "#/server/release-multipart";
import { openLocalD1 } from "./d1-binding";
import { createTestD1 } from "./d1-db";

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
let db: D1Database | undefined;
export const env: { DB: D1Database; [key: string]: unknown } = {
	get DB() {
		const localDir = process.env.PUSHSTACK_LOCAL_DIR;
		db ??= localDir ? openLocalD1(localDir).binding : createTestD1().binding;
		return db;
	},
};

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

/**
 * A Durable Object's SQLite storage: a file per object under
 * PUSHSTACK_LOCAL_DIR (`pnpm dev`, so refs survive a restart like the
 * git objects beside them), otherwise in memory.
 */
async function createNodeSqlStorage(name: string) {
	const { DatabaseSync } = await import("node:sqlite");
	const localDir = process.env.PUSHSTACK_LOCAL_DIR;
	let location = ":memory:";
	if (localDir) {
		const { mkdirSync } = await import("node:fs");
		const path = await import("node:path");
		const dir = path.join(localDir, "durable-objects");
		mkdirSync(dir, { recursive: true });
		location = path.join(dir, `${encodeURIComponent(name)}.sqlite`);
	}
	const db = new DatabaseSync(location);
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
		const storage = await createNodeSqlStorage(name);
		const { RepoStoreCore } = await import("../server/repo-store-core");
		// The real Durable Object deletes reaped pack objects from the same
		// bucket the Worker writes; keep that coupling visible to tests.
		return new RepoStoreCore(
			storage,
			env.STORAGE as ConstructorParameters<typeof RepoStoreCore>[1],
		);
	})();
	const call = (method: string, args: unknown[]) =>
		corePromise.then((core) => {
			const fn = (
				core as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>
			)[method];
			if (typeof fn !== "function") {
				throw new TypeError(
					`The RPC receiver does not implement the method "${method}".`,
				);
			}
			return fn.apply(core, args);
		});
	// As on workerd, a stub method's own properties (`apply`, `call`, ...) are
	// remote calls too: only invoking it directly reaches the method.
	const rpcMethod = (path: string): unknown =>
		new Proxy((...args: unknown[]) => call(path, args), {
			get: (_target, property) =>
				typeof property === "string" ? rpcMethod(property) : undefined,
		});
	const stub: NodeRepoStoreStub = new Proxy(
		{},
		{ get: (_target, property: string) => rpcMethod(property) },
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

interface LocalMultipartPart {
	etag: string;
	bytes: Uint8Array;
}

const multipartUploads = new Map<
	string,
	{ key: string; parts: Map<number, LocalMultipartPart> }
>();

function resumeMultipartUpload(
	key: string,
	uploadId: string,
): ReleaseMultipartUpload {
	function pending() {
		const upload = multipartUploads.get(uploadId);
		if (!upload || upload.key !== key)
			throw new Error("No such multipart upload");
		return upload;
	}

	return {
		uploadId,
		async uploadPart(partNumber, bytes) {
			const etag = crypto.randomUUID();
			pending().parts.set(partNumber, { etag, bytes: bytes.slice() });
			return { partNumber, etag };
		},
		async complete(parts) {
			const upload = pending();
			const chunks = parts.map(({ partNumber, etag }) => {
				const part = upload.parts.get(partNumber);
				if (!part || part.etag !== etag)
					throw new Error("Invalid multipart ETag");
				return part.bytes;
			});
			multipartUploads.delete(uploadId);
			const bytes = Buffer.concat(chunks);
			const { releaseAssetStorage } = await import("../server/git-fs");
			await releaseAssetStorage.put(key, bytes);
			return { size: bytes.byteLength };
		},
		async abort() {
			if (multipartUploads.get(uploadId)?.key === key)
				multipartUploads.delete(uploadId);
		},
	};
}

const localMultipartBucket = {
	async createMultipartUpload(key: string) {
		const id = crypto.randomUUID();
		multipartUploads.set(id, { key, parts: new Map() });
		return resumeMultipartUpload(key, id);
	},
	resumeMultipartUpload,
};

env.LOCAL_RELEASE_MULTIPART = localMultipartBucket;

/** Opt-in binding for tests that inspect the repository's R2 objects. */
export async function installTestR2(): Promise<Set<string>> {
	const { MemoryObjectStore } = await import("git-fs-s3");
	const store = new MemoryObjectStore();
	const keys = new Set<string>();
	env.STORAGE = {
		...localMultipartBucket,
		async get(
			key: string,
			options?: { range: { offset: number; length: number } },
		) {
			const range = options?.range;
			const bytes = range
				? await store.getRange(
						key,
						range.offset,
						range.offset + range.length - 1,
					)
				: await store.get(key);
			if (!bytes) return null;
			const blob = new NodeBlob([bytes as Uint8Array<ArrayBuffer>]);
			return {
				size: bytes.byteLength,
				body: blob.stream(),
				arrayBuffer: () => blob.arrayBuffer(),
			};
		},
		async put(key: string, value: Uint8Array | ReadableStream<Uint8Array>) {
			const bytes =
				value instanceof ReadableStream
					? new Uint8Array(await new Response(value).arrayBuffer())
					: value;
			await store.put(key, bytes);
			keys.add(key);
		},
		async delete(target: string | string[]) {
			for (const key of [target].flat()) {
				await store.delete(key);
				keys.delete(key);
			}
		},
		head: (key: string) => store.head(key),
		async list(
			options: { prefix?: string; delimiter?: string; limit?: number } = {},
		) {
			const { objects, prefixes } = await store.list(
				options.prefix ?? "",
				options,
			);
			return { objects, delimitedPrefixes: prefixes, truncated: false };
		},
	};
	return keys;
}
