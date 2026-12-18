import { env } from "cloudflare:workers";
import { drizzle } from "drizzle-orm/d1";
import { isPerfLogEnabled } from "#/lib/perf-log";
import { perfNote } from "#/server/perf-log";
import { relations } from "./relations";

// SQL text only: parameters can carry user data.
const logger = isPerfLogEnabled()
	? { logQuery: (query: string) => perfNote(`sql ${query}`) }
	: undefined;

export const db = drizzle(env.DB, { relations, logger });
