import path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

function assertD1Statement(query: string) {
	if (/^\s*(begin|commit|end|rollback|savepoint|release)\b/i.test(query)) {
		throw new Error(
			"D1 does not support interactive transactions; use batch()",
		);
	}
}

class PreparedStatement {
	constructor(
		private readonly db: DatabaseSync,
		private readonly query: string,
		private readonly values: SQLInputValue[] = [],
	) {}

	bind(...values: unknown[]) {
		if (values.length > 100)
			throw new Error("D1 allows only 100 bound parameters per statement");
		return new PreparedStatement(
			this.db,
			this.query,
			values.map((value) => {
				if (typeof value === "boolean") return Number(value);
				if (value instanceof ArrayBuffer) return new Uint8Array(value);
				if (ArrayBuffer.isView(value))
					return new Uint8Array(
						value.buffer,
						value.byteOffset,
						value.byteLength,
					);
				if (
					value === null ||
					typeof value === "string" ||
					typeof value === "number"
				)
					return value;
				throw new TypeError("Unsupported D1 parameter");
			}),
		);
	}

	private prepare() {
		assertD1Statement(this.query);
		return this.db.prepare(this.query);
	}

	execute() {
		const statement = this.prepare();
		const results = statement.all(...this.values);
		const stats = this.db
			.prepare(
				"SELECT changes() AS changes, last_insert_rowid() AS last_row_id",
			)
			.get();
		return { success: true as const, results, meta: stats };
	}

	async all() {
		return this.execute();
	}

	async run() {
		return this.execute();
	}

	async first(column?: string) {
		const row = this.prepare().get(...this.values);
		if (column === undefined || !row) return row ?? null;
		if (!Object.hasOwn(row, column))
			throw new Error(`D1 result has no column named ${column}`);
		return row[column];
	}

	async raw(options?: { columnNames?: boolean }) {
		const statement = this.prepare();
		statement.setReturnArrays(true);
		const rows = statement.all(...this.values);
		return options?.columnNames
			? [statement.columns().map((column) => column.name), ...rows]
			: rows;
	}
}

export function openD1(file = ":memory:") {
	const sqlite = new DatabaseSync(file, {
		enableForeignKeyConstraints: true,
		// Playwright may access the same local file as the Node dev server.
		timeout: 5_000,
	});
	const binding = {
		prepare: (query: string) => new PreparedStatement(sqlite, query),
		async batch(statements: PreparedStatement[]) {
			sqlite.exec("BEGIN");
			try {
				const results = statements.map((statement) => statement.execute());
				sqlite.exec("COMMIT");
				return results;
			} catch (error) {
				sqlite.exec("ROLLBACK");
				throw error;
			}
		},
		async exec(query: string) {
			const start = performance.now();
			const statements = query.trim().split("\n");
			for (const statement of statements) {
				assertD1Statement(statement);
				sqlite.exec(statement);
			}
			return { count: statements.length, duration: performance.now() - start };
		},
	};

	// Only the D1 methods used by Drizzle and local fixtures are simulated.
	return { sqlite, binding: binding as unknown as D1Database };
}

export function openLocalD1(directory: string) {
	return openD1(path.join(directory, "db.sqlite"));
}
