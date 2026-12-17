/**
 * An in-memory Postgres (pglite) holding the app's real schema, loaded from the
 * template `globalSetup` built once for the whole run (see
 * test-db-template.ts). Every call loads its own instance from that template,
 * so each test file starts from an empty database. Use from a
 * `vi.mock("#/db", …)` factory:
 *   vi.mock("#/db", async () => ({ db: await (await import("<relative path to src/test/pglite-db>")).createTestDb() }));
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { relations } from "#/db/relations";
import { loadTestTemplate } from "./test-db-template";

// One read per worker process; every instance is built from the same bytes.
let template: Promise<Blob> | undefined;

export async function createTestDb(options?: {
	/** Called with every query's SQL text (query-count tests). */
	onQuery?: (query: string) => void;
}) {
	template ??= loadTestTemplate().then((bytes) => new Blob([bytes]));
	const onQuery = options?.onQuery;
	const base = drizzle({
		client: new PGlite({ loadDataDir: await template }),
		relations,
		...(onQuery && { logger: { logQuery: (query: string) => onQuery(query) } }),
	});
	// Mirror the production db proxy's transaction context: code inside a
	// db.transaction callback keeps using the module-level db import, which
	// must resolve to the transaction's connection (PGlite deadlocks on a
	// nested query through the base connection).
	const transactionDb = new AsyncLocalStorage<typeof base>();
	return new Proxy(base, {
		get(target, property) {
			if (property === "transaction") {
				return (callback: (tx: unknown) => unknown, config?: unknown) =>
					target.transaction(
						async (tx) =>
							transactionDb.run(tx as unknown as typeof base, () =>
								callback(tx),
							),
						config as never,
					);
			}
			const active = transactionDb.getStore() ?? target;
			const value = Reflect.get(active, property, active);
			return typeof value === "function" ? value.bind(active) : value;
		},
	});
}
