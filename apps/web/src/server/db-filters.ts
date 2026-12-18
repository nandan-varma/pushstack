import { type SQLWrapper, sql } from "drizzle-orm";

/** A LIKE pattern matching `text` literally anywhere (`%`, `_`, `\` escaped). */
export const containing = (text: string) =>
	`%${text.replace(/[\\%_]/g, "\\$&")}%`;

/** SQLite requires an explicit escape character for LIKE. */
export const likeContains = (column: SQLWrapper, text: string) =>
	sql`${column} like ${containing(text)} escape '\\'`;

export const jsonArrayContains = (column: SQLWrapper, value: string) =>
	sql`exists (select 1 from json_each(${column}) where value = ${value})`;

/** A variable-size IN list packed into one D1 bound parameter. */
export const inJsonArray = (
	column: SQLWrapper,
	values: readonly (number | string)[],
) => sql`${column} in (select value from json_each(${JSON.stringify(values)}))`;

export function parseJson<T>(value: unknown): T {
	if (typeof value !== "string")
		throw new TypeError("Expected JSON text from D1");
	return JSON.parse(value) as T;
}
