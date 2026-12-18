import { getTableColumns, type InferInsertModel } from "drizzle-orm";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";
import { db } from "#/db";

/** D1 allows 100 bound parameters per statement. */
const MAX_BOUND_PARAMETERS = 100;

/**
 * Insert many rows atomically. D1 caps a statement at 100 bound parameters, so
 * the rows are split into statements that fit. If more than one statement
 * is needed, D1 runs them as a single transaction via `db.batch()`.
 */
export async function insertAll<T extends SQLiteTable>(
	table: T,
	rows: InferInsertModel<T>[],
	options?: { onConflictDoNothing?: boolean },
): Promise<void> {
	if (rows.length === 0) return;
	const columns = Object.keys(getTableColumns(table)).length;
	const perStatement = Math.max(1, Math.floor(MAX_BOUND_PARAMETERS / columns));
	const statements = [];
	for (let i = 0; i < rows.length; i += perStatement) {
		const insert = db
			.insert(table)
			.values(rows.slice(i, i + perStatement) as never);
		statements.push(
			options?.onConflictDoNothing ? insert.onConflictDoNothing() : insert,
		);
	}
	const [first, ...rest] = statements;
	if (rest.length === 0) {
		await first;
	} else {
		await db.batch([first, ...rest]);
	}
}
