/**
 * RepoStore's SQLite-backed state machine, separated from the Durable Object
 * binding so Node tests can run the same SQL over node:sqlite.
 *
 * A repository and its wiki share one instance, with refs/HEAD keyed by
 * `kind`. Each gist has a separate instance.
 */
import type {
	CommitPublishInput,
	CommitPublishResult,
	PublishLease,
	RecordPackInput,
	RefHead,
	RefSnapshot,
} from "git-fs-s3";

export interface SqlCursorLike<T> {
	toArray(): T[];
}

export interface SqlStorageLike {
	exec<T = Record<string, unknown>>(
		query: string,
		...bindings: unknown[]
	): SqlCursorLike<T>;
}

export interface DurableStorageLike {
	sql: SqlStorageLike;
	transactionSync?<T>(fn: () => T): T;
	setAlarm?(scheduledTime: number | Date): Promise<void>;
	getAlarm?(): Promise<number | null>;
	deleteAlarm?(): Promise<void>;
}

export interface R2BindingLike {
	delete(key: string | string[]): Promise<void>;
}

const PACKAGE_LEASE_MS = 60_000;
const ZERO_OID = "0".repeat(40);

interface MetaRow extends Record<string, unknown> {
	initialized: number;
	generation: number;
}
interface HeadRow extends Record<string, unknown> {
	ref: string | null;
	oid: string | null;
}
interface RefRow extends Record<string, unknown> {
	name: string;
	oid: string;
}
interface PublishRow extends Record<string, unknown> {
	fence: number;
	holder: string;
	expires_at: number;
	generation: number;
	committed: number;
}
interface PackRow extends Record<string, unknown> {
	sha: string;
	key: string;
	size: number;
	object_count: number;
	state: string;
}

/** The checksum of a pack with no objects, which is always the same. */
const EMPTY_PACK_SHA = "029d08823bd8a8eab510ad6ac75c823cfd3ed31e";

const SCHEMA = [
	`CREATE TABLE IF NOT EXISTS meta (kind TEXT PRIMARY KEY, initialized INTEGER NOT NULL DEFAULT 0, generation INTEGER NOT NULL DEFAULT 0)`,
	`CREATE TABLE IF NOT EXISTS refs (kind TEXT NOT NULL, name TEXT NOT NULL, oid TEXT NOT NULL, PRIMARY KEY (kind, name))`,
	`CREATE TABLE IF NOT EXISTS head (kind TEXT PRIMARY KEY, ref TEXT, oid TEXT)`,
	`CREATE TABLE IF NOT EXISTS packs (kind TEXT NOT NULL, sha TEXT NOT NULL, key TEXT NOT NULL, size INTEGER NOT NULL DEFAULT 0, object_count INTEGER NOT NULL DEFAULT 0, keep_until INTEGER, state TEXT NOT NULL DEFAULT 'committed', PRIMARY KEY (kind, sha))`,
	`CREATE TABLE IF NOT EXISTS repo_limits (kind TEXT PRIMARY KEY, bytes INTEGER NOT NULL DEFAULT 0, objects INTEGER NOT NULL DEFAULT 0)`,
	`CREATE TABLE IF NOT EXISTS publish (kind TEXT PRIMARY KEY, fence INTEGER NOT NULL DEFAULT 0, holder TEXT NOT NULL DEFAULT '', expires_at INTEGER NOT NULL DEFAULT 0, generation INTEGER NOT NULL DEFAULT 0, committed INTEGER NOT NULL DEFAULT 0)`,
	`CREATE TABLE IF NOT EXISTS maintenance (id INTEGER PRIMARY KEY CHECK (id = 1), next_at INTEGER, attempts INTEGER NOT NULL DEFAULT 0)`,
	// The pack of no objects is never stored, but ref-only pushes recorded it
	// until #509; readers now list packs from this table.
	`DELETE FROM packs WHERE sha = '${EMPTY_PACK_SHA}'`,
];

export class RepoStoreCore {
	private readonly sql: SqlStorageLike;
	private readonly storage?: DurableStorageLike;
	private readonly bucket?: R2BindingLike;

	constructor(storage: DurableStorageLike, bucket?: R2BindingLike) {
		this.storage = storage;
		this.sql = storage.sql;
		this.bucket = bucket;
		for (const statement of SCHEMA) this.sql.exec(statement);
	}

	private rows<T extends Record<string, unknown>>(
		query: string,
		...bindings: unknown[]
	): T[] {
		return this.sql.exec<T>(query, ...bindings).toArray();
	}

	private one<T extends Record<string, unknown>>(
		query: string,
		...bindings: unknown[]
	): T | undefined {
		return this.rows<T>(query, ...bindings)[0];
	}

	private run(query: string, ...bindings: unknown[]): void {
		this.sql.exec(query, ...bindings);
	}

	private tx<T>(fn: () => T): T {
		if (this.storage?.transactionSync) {
			return this.storage.transactionSync(fn);
		}
		this.run("BEGIN");
		try {
			const result = fn();
			this.run("COMMIT");
			return result;
		} catch (error) {
			this.run("ROLLBACK");
			throw error;
		}
	}

	private async armAlarm(when: number | null): Promise<void> {
		if (!this.storage?.setAlarm) return;
		if (when === null) return;
		await this.storage.setAlarm(when);
	}

	/** The active publish fence for this exact kind (ref writes check this). */
	private activePublish(kind: string, now: number): PublishRow | undefined {
		const row = this.one<PublishRow>(
			"SELECT fence, holder, expires_at, generation, committed FROM publish WHERE kind = ?",
			kind,
		);
		return row && row.holder !== "" && row.expires_at > now ? row : undefined;
	}

	/**
	 * Whether starting a publish for kind must wait: either its own fence or a
	 * repo-wide wildcard lock (withRepositoryLock) is active. A wildcard request
	 * waits on any active kind within this Durable Object.
	 */
	private activePublishConflict(kind: string, now: number): boolean {
		if (kind === "*") {
			return (
				this.one<{ kind: string }>(
					"SELECT kind FROM publish WHERE holder <> '' AND expires_at > ? LIMIT 1",
					now,
				) !== undefined
			);
		}
		return (
			this.one<{ kind: string }>(
				"SELECT kind FROM publish WHERE holder <> '' AND expires_at > ? AND (kind = ? OR kind = '*') LIMIT 1",
				now,
				kind,
			) !== undefined
		);
	}

	private refreshLimits(kind: string): void {
		const totals = this.one<{ bytes: number | null; objects: number | null }>(
			"SELECT SUM(size) AS bytes, SUM(object_count) AS objects FROM packs WHERE kind = ? AND state = 'committed'",
			kind,
		);
		this.run(
			"INSERT INTO repo_limits (kind, bytes, objects) VALUES (?, ?, ?) ON CONFLICT(kind) DO UPDATE SET bytes = excluded.bytes, objects = excluded.objects",
			kind,
			Number(totals?.bytes ?? 0),
			Number(totals?.objects ?? 0),
		);
	}

	async snapshot(kind: string): Promise<RefSnapshot> {
		const meta = this.one<MetaRow>(
			"SELECT initialized, generation FROM meta WHERE kind = ?",
			kind,
		);
		const headRow = this.one<HeadRow>(
			"SELECT ref, oid FROM head WHERE kind = ?",
			kind,
		);
		const refRows = this.rows<RefRow>(
			"SELECT name, oid FROM refs WHERE kind = ? ORDER BY name",
			kind,
		);
		const refs: Record<string, string> = {};
		for (const row of refRows) refs[row.name] = row.oid;
		let head: RefHead = { ref: null, oid: null };
		if (headRow) {
			head = headRow.ref
				? { ref: headRow.ref, oid: refs[headRow.ref] ?? null }
				: { ref: null, oid: headRow.oid ?? null };
		}
		return {
			initialized: Boolean(meta?.initialized),
			generation: Number(meta?.generation ?? 0),
			head,
			refs,
			packs: this.packKeysOf(kind),
		};
	}

	async packKeys(kind: string): Promise<string[]> {
		return this.packKeysOf(kind);
	}

	/** Every indexed pack, pending ones included: a push reads its own pack before it commits. */
	private packKeysOf(kind: string): string[] {
		return this.rows<{ key: string }>(
			"SELECT key FROM packs WHERE kind = ? ORDER BY sha",
			kind,
		).map((row) => row.key);
	}

	async init(kind: string, defaultBranch: string): Promise<void> {
		this.tx(() => {
			const existing = this.one<MetaRow>(
				"SELECT initialized, generation FROM meta WHERE kind = ?",
				kind,
			);
			if (existing?.initialized) return;
			this.run(
				"INSERT INTO meta (kind, initialized, generation) VALUES (?, 1, 1) ON CONFLICT(kind) DO UPDATE SET initialized = 1, generation = meta.generation + 1",
				kind,
			);
			this.run(
				"INSERT INTO head (kind, ref, oid) VALUES (?, ?, NULL) ON CONFLICT(kind) DO UPDATE SET ref = excluded.ref, oid = NULL",
				kind,
				`refs/heads/${defaultBranch}`,
			);
			this.run(
				"INSERT INTO publish (kind, fence, holder, expires_at, generation) VALUES (?, 0, '', 0, 0) ON CONFLICT(kind) DO NOTHING",
				kind,
			);
			this.run(
				"INSERT INTO repo_limits (kind, bytes, objects) VALUES (?, 0, 0) ON CONFLICT(kind) DO NOTHING",
				kind,
			);
		});
	}

	async getRef(kind: string, name: string): Promise<string | null> {
		return (
			this.one<{ oid: string }>(
				"SELECT oid FROM refs WHERE kind = ? AND name = ?",
				kind,
				name,
			)?.oid ?? null
		);
	}

	async listRefs(
		kind: string,
		prefix: string,
	): Promise<Array<{ name: string; oid: string }>> {
		return this.rows<{ name: string; oid: string }>(
			"SELECT name, oid FROM refs WHERE kind = ? ORDER BY name",
			kind,
		).filter((row) => row.name.startsWith(prefix));
	}

	async setRef(kind: string, name: string, oid: string): Promise<void> {
		this.tx(() => {
			const now = Date.now();
			if (this.activePublish(kind, now)) {
				throw new Error("A push is in progress for this repository");
			}
			this.run(
				"INSERT INTO meta (kind, initialized, generation) VALUES (?, 1, 1) ON CONFLICT(kind) DO UPDATE SET generation = meta.generation + 1",
				kind,
			);
			this.run(
				"INSERT INTO refs (kind, name, oid) VALUES (?, ?, ?) ON CONFLICT(kind, name) DO UPDATE SET oid = excluded.oid",
				kind,
				name,
				oid,
			);
		});
	}

	async deleteRef(kind: string, name: string): Promise<boolean> {
		return this.tx(() => {
			const now = Date.now();
			if (this.activePublish(kind, now)) {
				throw new Error("A push is in progress for this repository");
			}
			const existing = this.one<{ name: string }>(
				"SELECT name FROM refs WHERE kind = ? AND name = ?",
				kind,
				name,
			);
			if (!existing) return false;
			this.run("DELETE FROM refs WHERE kind = ? AND name = ?", kind, name);
			this.run(
				"UPDATE meta SET generation = generation + 1 WHERE kind = ?",
				kind,
			);
			return true;
		});
	}

	async setHead(
		kind: string,
		head: { ref?: string | null; oid?: string | null },
	): Promise<void> {
		this.tx(() => {
			const ref = head.ref ?? null;
			const oid = ref === null ? (head.oid ?? null) : null;
			this.run(
				"INSERT INTO meta (kind, initialized, generation) VALUES (?, 1, 1) ON CONFLICT(kind) DO UPDATE SET initialized = 1, generation = meta.generation + 1",
				kind,
			);
			this.run(
				"INSERT INTO head (kind, ref, oid) VALUES (?, ?, ?) ON CONFLICT(kind) DO UPDATE SET ref = excluded.ref, oid = excluded.oid",
				kind,
				ref,
				oid,
			);
			this.run(
				"INSERT INTO publish (kind, fence, holder, expires_at, generation) VALUES (?, 0, '', 0, 0) ON CONFLICT(kind) DO NOTHING",
				kind,
			);
		});
	}

	async beginPublish(kind: string): Promise<PublishLease> {
		const now = Date.now();
		const lease = this.tx(() => {
			this.run(
				"INSERT INTO publish (kind, fence, holder, expires_at, generation) VALUES (?, 0, '', 0, 0) ON CONFLICT(kind) DO NOTHING",
				kind,
			);
			const row = this.one<PublishRow>(
				"SELECT fence, holder, expires_at, generation, committed FROM publish WHERE kind = ?",
				kind,
			);
			if (!row) throw new Error("publish row missing");
			if (this.activePublishConflict(kind, now)) {
				throw new Error("A push is already in progress for this repository");
			}
			const meta = this.one<MetaRow>(
				"SELECT initialized, generation FROM meta WHERE kind = ?",
				kind,
			);
			const snapshotGeneration = Number(meta?.generation ?? 0);
			const fence = Number(row.fence) + 1;
			const token = crypto.randomUUID();
			const expiresAt = now + PACKAGE_LEASE_MS;
			this.run(
				"UPDATE publish SET fence = ?, holder = ?, expires_at = ?, generation = ?, committed = 0 WHERE kind = ?",
				fence,
				token,
				expiresAt,
				snapshotGeneration,
				kind,
			);
			return { token, snapshotGeneration, expiresAt };
		});
		await this.armAlarm(lease.expiresAt);
		return lease;
	}

	async commitPublish(
		kind: string,
		input: CommitPublishInput,
	): Promise<CommitPublishResult> {
		let alarmAt: number | null = null;
		const result = this.tx<CommitPublishResult>(() => {
			const now = Date.now();
			const publish = this.one<PublishRow>(
				"SELECT fence, holder, expires_at, generation, committed FROM publish WHERE kind = ?",
				kind,
			);
			const rejectAll = (reason: string): CommitPublishResult => ({
				ok: false,
				reason,
				results: input.updates.map((update) => ({
					refName: update.refName,
					ok: false,
					reason,
				})),
			});
			if (
				!publish ||
				publish.holder !== input.token ||
				publish.expires_at <= now
			) {
				return rejectAll("publish fence expired");
			}
			if (publish.committed) {
				return rejectAll("publish fence already committed");
			}
			const meta = this.one<MetaRow>(
				"SELECT initialized, generation FROM meta WHERE kind = ?",
				kind,
			);
			const generation = Number(meta?.generation ?? 0);
			if (generation !== input.snapshotGeneration) {
				return rejectAll("refs changed since the push started");
			}
			const current = new Map(
				this.rows<RefRow>(
					"SELECT name, oid FROM refs WHERE kind = ?",
					kind,
				).map((row) => [row.name, row.oid]),
			);
			const seen = new Set<string>();
			const results: CommitPublishResult["results"] = [];
			let failed = false;
			for (const update of input.updates) {
				if (seen.has(update.refName)) {
					results.push({
						refName: update.refName,
						ok: false,
						reason: "duplicate ref update",
					});
					failed = true;
					continue;
				}
				seen.add(update.refName);
				const expected = update.oldOid === ZERO_OID ? null : update.oldOid;
				const actual = current.get(update.refName) ?? null;
				if (actual !== expected) {
					results.push({
						refName: update.refName,
						ok: false,
						reason: "non-fast-forward, ref updated by another push",
					});
					failed = true;
				} else {
					results.push({ refName: update.refName, ok: true });
				}
			}
			if (failed) return { ok: false, results };
			for (const update of input.updates) {
				if (update.newOid === ZERO_OID) {
					this.run(
						"DELETE FROM refs WHERE kind = ? AND name = ?",
						kind,
						update.refName,
					);
				} else {
					this.run(
						"INSERT INTO refs (kind, name, oid) VALUES (?, ?, ?) ON CONFLICT(kind, name) DO UPDATE SET oid = excluded.oid",
						kind,
						update.refName,
						update.newOid,
					);
				}
			}
			const nextGeneration = generation + 1;
			this.run(
				"INSERT INTO meta (kind, initialized, generation) VALUES (?, 1, ?) ON CONFLICT(kind) DO UPDATE SET initialized = 1, generation = excluded.generation",
				kind,
				nextGeneration,
			);
			if (input.pack) {
				const existing = this.one<PackRow>(
					"SELECT sha, key, size, object_count, state FROM packs WHERE kind = ? AND key = ?",
					kind,
					input.pack.key,
				);
				const sha = input.pack.sha ?? existing?.sha ?? input.pack.key;
				this.run(
					"INSERT INTO packs (kind, sha, key, size, object_count, state) VALUES (?, ?, ?, ?, ?, 'committed') ON CONFLICT(kind, sha) DO UPDATE SET key = excluded.key, size = excluded.size, object_count = excluded.object_count, state = 'committed'",
					kind,
					sha,
					input.pack.key,
					input.pack.size,
					input.pack.objectCount,
				);
			}
			this.run(
				"UPDATE publish SET holder = '', expires_at = 0, committed = 0, generation = ? WHERE kind = ?",
				nextGeneration,
				kind,
			);
			this.refreshLimits(kind);
			const count = this.one<{ count: number }>(
				"SELECT COUNT(*) AS count FROM packs WHERE kind = ? AND state = 'committed'",
				kind,
			);
			if (Number(count?.count ?? 0) >= 4) {
				const nextAt = now;
				this.run(
					"INSERT INTO maintenance (id, next_at, attempts) VALUES (1, ?, 0) ON CONFLICT(id) DO UPDATE SET next_at = COALESCE(maintenance.next_at, excluded.next_at)",
					nextAt,
				);
				alarmAt = nextAt;
			}
			return { ok: true, results, generation: nextGeneration };
		});
		if (alarmAt !== null) await this.armAlarm(alarmAt);
		return result;
	}

	async abortPublish(kind: string, token: string): Promise<void> {
		const pending = this.tx(() => {
			const publish = this.one<PublishRow>(
				"SELECT fence, holder, expires_at, generation, committed FROM publish WHERE kind = ?",
				kind,
			);
			if (publish?.holder !== token) return [];
			this.run(
				"UPDATE publish SET holder = '', expires_at = 0, committed = 0 WHERE kind = ?",
				kind,
			);
			const rows = this.rows<PackRow>(
				"SELECT sha, key, size, object_count, state FROM packs WHERE kind = ? AND state = 'pending'",
				kind,
			);
			this.run("DELETE FROM packs WHERE kind = ? AND state = 'pending'", kind);
			return rows.map((row) => row.key);
		});
		if (this.bucket) {
			for (const key of pending) {
				await this.bucket.delete(key).catch(() => {});
				await this.bucket
					.delete(key.replace(/\.pack$/, ".idx"))
					.catch(() => {});
			}
		}
	}

	async recordPack(kind: string, pack: RecordPackInput): Promise<void> {
		this.tx(() => {
			const now = Date.now();
			const state = this.activePublish(kind, now) ? "pending" : "committed";
			const existing = this.one<PackRow>(
				"SELECT sha, key, size, object_count, state FROM packs WHERE kind = ? AND sha = ?",
				kind,
				pack.sha,
			);
			const size = pack.size ?? Number(existing?.size ?? 0);
			const objectCount =
				pack.objectCount ?? Number(existing?.object_count ?? 0);
			this.run(
				"INSERT INTO packs (kind, sha, key, size, object_count, state) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(kind, sha) DO UPDATE SET key = excluded.key, size = excluded.size, object_count = excluded.object_count, state = CASE WHEN packs.state = 'committed' THEN 'committed' ELSE excluded.state END",
				kind,
				pack.sha,
				pack.key,
				size,
				objectCount,
				state,
			);
			this.refreshLimits(kind);
		});
	}

	async deletePack(kind: string, key: string): Promise<void> {
		this.tx(() => {
			this.run("DELETE FROM packs WHERE kind = ? AND key = ?", kind, key);
			this.refreshLimits(kind);
		});
	}

	async listPacks(kind: string): Promise<
		Array<{
			sha: string;
			key: string;
			size: number;
			objectCount: number;
			state: string;
		}>
	> {
		return this.rows<PackRow>(
			"SELECT sha, key, size, object_count, state FROM packs WHERE kind = ? ORDER BY sha",
			kind,
		).map((row) => ({
			sha: row.sha,
			key: row.key,
			size: Number(row.size),
			objectCount: Number(row.object_count),
			state: row.state,
		}));
	}

	async deleteAll(): Promise<void> {
		this.tx(() => {
			for (const table of [
				"refs",
				"head",
				"packs",
				"repo_limits",
				"publish",
				"maintenance",
				"meta",
			]) {
				this.run(`DELETE FROM ${table}`);
			}
		});
	}

	async alarm(): Promise<void> {
		const now = Date.now();
		const reapedKeys: string[] = [];
		this.tx(() => {
			const expired = this.rows<PackRow>(
				"SELECT p.sha, p.key, p.size, p.object_count, p.state FROM packs p JOIN publish pub ON pub.kind = p.kind WHERE p.state = 'pending' AND pub.holder <> '' AND pub.expires_at <= ?",
				now,
			);
			for (const pack of expired) reapedKeys.push(pack.key);
			this.run(
				"UPDATE publish SET holder = '', expires_at = 0, committed = 0 WHERE holder <> '' AND expires_at <= ?",
				now,
			);
			this.run(
				"DELETE FROM packs WHERE state = 'pending' AND EXISTS (SELECT 1 FROM publish pub WHERE pub.kind = packs.kind AND pub.holder = '' AND pub.expires_at = 0)",
			);
			this.run(
				"UPDATE maintenance SET next_at = NULL, attempts = attempts + 1 WHERE id = 1 AND next_at IS NOT NULL AND next_at <= ?",
				now,
			);
		});
		if (this.bucket) {
			for (const key of reapedKeys) {
				await this.bucket.delete(key).catch(() => {});
				await this.bucket
					.delete(key.replace(/\.pack$/, ".idx"))
					.catch(() => {});
			}
		}
	}
}
