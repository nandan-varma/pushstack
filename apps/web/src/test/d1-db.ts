import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/d1";
import { migrate } from "drizzle-orm/d1/migrator";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { relations } from "#/db/relations";
import { openD1, openLocalD1 } from "./d1-binding";

const migrationsFolder = fileURLToPath(
	new URL("../../drizzle", import.meta.url),
);

let migrationSql: string | undefined;

export function createTestD1() {
	if (migrationSql === undefined) {
		const migrations = readMigrationFiles({ migrationsFolder });
		if (!migrations.length) throw new Error("No D1 migrations found");
		migrationSql = migrations.flatMap((migration) => migration.sql).join("\n");
	}
	const local = openD1();
	local.sqlite.exec(migrationSql);
	return local;
}

export function createTestDb(options?: { onQuery?: (query: string) => void }) {
	return drizzle(createTestD1().binding, {
		relations,
		logger: options?.onQuery && { logQuery: options.onQuery },
	});
}

export async function migrateLocalD1(directory: string): Promise<void> {
	const { sqlite, binding } = openLocalD1(directory);
	try {
		await migrate(drizzle(binding), { migrationsFolder });
	} finally {
		sqlite.close();
	}
}
