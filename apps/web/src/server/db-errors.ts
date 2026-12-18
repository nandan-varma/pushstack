/** Drizzle and D1 can each wrap the SQLite error in a cause. */
export function isUniqueViolation(error: unknown): boolean {
	for (let current = error; current instanceof Error; current = current.cause) {
		if (current.message.startsWith("Failed query:")) continue;
		if (/(?:^|: )UNIQUE constraint failed(?::|$)/.test(current.message))
			return true;
	}
	return false;
}
