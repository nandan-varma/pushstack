import { sql } from "drizzle-orm";
import { db } from "#/db";

/**
 * Run a count-then-insert cap check atomically under a Postgres transaction +
 * advisory xact lock (the Workers replacement for repo_locks leases).
 */
export function withDatabaseLock<T>(
	lockKey: string,
	fn: () => Promise<T>,
): Promise<T> {
	return db.transaction(async (tx) => {
		await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${lockKey}))`);
		return fn();
	});
}
