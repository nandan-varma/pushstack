// @vitest-environment node
import { sql } from "drizzle-orm";
import { expect, test } from "vitest";
import { repositories } from "#/db/app-schema";
import { user } from "#/db/schema";
import { createTestD1, createTestDb } from "./d1-db";

test("applies the baseline with foreign keys and a fresh user API ID sequence", async () => {
	const db = createTestDb();
	const fixture = {
		id: "user-1",
		name: "User",
		username: "user-1",
		email: "user@example.test",
	};
	await db.insert(user).values(fixture);
	expect(await db.query.user.findFirst()).toMatchObject({
		apiId: 1,
		nextProjectNumber: 1,
	});
	await db.delete(user);
	await db.insert(user).values(fixture);
	expect(await db.query.user.findFirst()).toMatchObject({ apiId: 2 });
	expect(await createTestDb().query.user.findFirst()).toBeUndefined();
	await expect(
		db.insert(repositories).values({ ownerId: "missing", name: "r" }),
	).rejects.toMatchObject({
		cause: expect.objectContaining({
			message: expect.stringMatching(/FOREIGN KEY/),
		}),
	});
});

test("rolls back a D1 batch when any statement fails", async () => {
	const db = createTestDb();
	const write = () =>
		db.insert(user).values({
			id: "u",
			name: "User",
			username: "user",
			email: "u@example.test",
		});
	await expect(db.batch([write(), write()])).rejects.toThrow();
	expect(await db.query.user.findFirst()).toBeUndefined();
	await db.batch([write(), db.run(sql`select 1`)]);
	expect(await db.query.user.findFirst()).toMatchObject({ apiId: 1 });
	await expect(db.transaction(async () => {})).rejects.toThrow();
});

test("preserves raw column order and enforces D1's parameter limit", async () => {
	const { binding, sqlite } = createTestD1();
	try {
		expect(
			await binding.prepare("select ? as x, ? as x").bind(1, 2).raw(),
		).toEqual([[1, 2]]);
		expect(() =>
			binding.prepare("select 1").bind(...Array(101).fill(1)),
		).toThrow(/100 bound parameters/);
	} finally {
		sqlite.close();
	}
});
