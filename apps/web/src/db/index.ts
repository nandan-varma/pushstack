import { env } from "cloudflare:workers";
import { AsyncLocalStorage } from "node:async_hooks";
import { createRequire } from "node:module";
import path from "node:path";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { isPerfLogEnabled } from "#/lib/perf-log";
import { perfNote } from "#/server/perf-log";
import { relations } from "./relations";

// SQL text (never parameters — they can carry user data) as notes in the
// current request's perf tree; see src/server/perf-log.ts.
const logger = isPerfLogEnabled()
	? { logQuery: (query: string) => perfNote(`sql ${query}`) }
	: undefined;

function createDb(client: Pool) {
	return drizzle({ client, relations, logger });
}

type PgDatabase = ReturnType<typeof createDb>;

/**
 * `pnpm dev:local` (PUSHSTACK_LOCAL_DIR): an on-disk pglite database whose
 * schema scripts/dev-local.ts pushed before the server started. pglite is a
 * dev dependency, so it's loaded with `require` here rather than imported —
 * it never reaches the production bundle.
 */
function createLocalDb(dir: string): PgDatabase {
	if (process.env.NODE_ENV === "production") {
		throw new Error("PUSHSTACK_LOCAL_DIR is for local development only");
	}
	const require = createRequire(import.meta.url);
	const { PGlite } = require("@electric-sql/pglite");
	const { drizzle: drizzlePglite } = require("drizzle-orm/pglite");
	return drizzlePglite({
		client: new PGlite(path.join(dir, "db")),
		relations,
		logger,
	}) as unknown as PgDatabase;
}

function createNodeDb(connectionString: string): PgDatabase {
	return createDb(
		new Pool({ connectionString, max: 5, allowExitOnIdle: true }),
	);
}

/**
 * Metadata-only database used as the Proxy target and for schema inspection
 * (Better Auth reads `db._` at module initialization, before any request).
 * Every query method is resolved from the active database instead.
 */
const metadataClient = {
	query() {
		return Promise.reject(
			new Error("Database accessed outside a Worker request context"),
		);
	},
};
const metadataDb = drizzle({
	client: metadataClient as unknown as Pool,
	relations,
	logger,
});

const localDir = process.env.PUSHSTACK_LOCAL_DIR;
const hasHyperdrive = Boolean((env as { HYPERDRIVE?: unknown }).HYPERDRIVE);
const requestDb = new AsyncLocalStorage<PgDatabase>();
let localDb: PgDatabase | undefined;
let nodeDb: PgDatabase | undefined;

function activeDatabase(): PgDatabase {
	const request = requestDb.getStore();
	if (request) return request;
	if (localDir) {
		localDb ??= createLocalDb(localDir);
		return localDb;
	}
	if (hasHyperdrive) {
		throw new Error("Database accessed outside a Worker request context");
	}
	const databaseUrl = process.env.DATABASE_URL;
	if (!databaseUrl) {
		throw new Error("DATABASE_URL environment variable is not set");
	}
	nodeDb ??= createNodeDb(databaseUrl);
	return nodeDb;
}

/**
 * Every Worker request gets its own pg pool over the Hyperdrive binding
 * (Workers cannot reuse sockets across requests; Hyperdrive pools upstream).
 * The exported `db` forwards every query to the database of the request that
 * is currently running, so module code and Better Auth keep one import.
 */
export function withRequestDatabase<T>(run: () => T): T {
	if (localDir) return run();
	const connectionString = (
		env as { HYPERDRIVE?: { connectionString?: string } }
	).HYPERDRIVE?.connectionString;
	if (!connectionString) {
		throw new Error("HYPERDRIVE binding is not configured");
	}
	const pool = new Pool({ connectionString, max: 5 });
	return requestDb.run(createDb(pool), run);
}

export const db = new Proxy(metadataDb, {
	get(target, property, receiver) {
		if (
			typeof property === "symbol" ||
			property === "_" ||
			property === "dialect"
		) {
			return Reflect.get(target, property, receiver);
		}
		const active = activeDatabase();
		const value = Reflect.get(active, property, active);
		return typeof value === "function" ? value.bind(active) : value;
	},
}) as PgDatabase;
