import type { Page } from "@playwright/test";
import { Client } from "pg";

// Shared across every e2e spec that needs a real, disposable user: registers
// go through the actual Postgres database (see auth.spec.ts's original
// comment) since there's no way to read the real verification email here.
//
// These helpers DELETE rows, and `.env.local` is the file a developer is most
// likely to have pointed at a real database, so the client refuses a non-local
// host unless `E2E_ALLOW_REMOTE_DB=1` is set deliberately.
function databaseUrl() {
	const url = process.env.DATABASE_URL;
	if (!url) {
		throw new Error("DATABASE_URL is not set — cannot verify test user email");
	}
	let host: string;
	try {
		host = new URL(url).hostname;
	} catch {
		throw new Error(
			"DATABASE_URL is not a valid URL — cannot verify test user email",
		);
	}
	const isLocal =
		host === "localhost" || host === "127.0.0.1" || host === "::1";
	if (!isLocal && process.env.E2E_ALLOW_REMOTE_DB !== "1") {
		throw new Error(
			`Refusing to run e2e against the remote database ${host}: these helpers ` +
				"delete rows. Point DATABASE_URL at a local database, or set " +
				"E2E_ALLOW_REMOTE_DB=1 to run against this one on purpose.",
		);
	}
	return url;
}

async function withClient<T>(fn: (client: Client) => Promise<T>): Promise<T> {
	const client = new Client({ connectionString: databaseUrl() });
	await client.connect();
	try {
		return await fn(client);
	} finally {
		await client.end();
	}
}

/** Tagged template over pg, preserving the old neon-on-row-array shape. */
export function dbClient() {
	return async (strings: TemplateStringsArray, ...values: unknown[]) => {
		let text = "";
		const params: unknown[] = [];
		strings.forEach((part, index) => {
			text += part;
			if (index < values.length) {
				params.push(values[index]);
				text += `$${params.length}`;
			}
		});
		const result = await withClient((client) => client.query(text, params));
		return result.rows;
	};
}

export async function verifyUserEmail(email: string) {
	await withClient((client) =>
		client.query('UPDATE "user" SET "emailVerified" = true WHERE email = $1', [
			email,
		]),
	);
}

export async function deleteTestUser(email: string) {
	await withClient(async (client) => {
		await client.query(
			'DELETE FROM "session" WHERE "userId" IN (SELECT id FROM "user" WHERE email = $1)',
			[email],
		);
		await client.query(
			'DELETE FROM "account" WHERE "userId" IN (SELECT id FROM "user" WHERE email = $1)',
			[email],
		);
		await client.query('DELETE FROM "user" WHERE email = $1', [email]);
	});
}

/**
 * Navigate and wait for the SPA to finish hydrating before interacting with
 * the page. Without this, a fast `fill()`+`click()` right after `page.goto()`
 * can land between first paint (SSR'd static markup) and React attaching
 * event handlers: typing into a controlled `<input>` before hydration writes
 * straight to the DOM, invisible to React state, and React's hydration then
 * resets the input back to its initial (empty) value; a `submit` click in
 * that same window falls through to the browser's native, JS-free form
 * submit (a GET to the current URL) instead of the real onSubmit handler.
 * This isn't just a test-speed artifact — real users get the exact same
 * failure from password-manager/browser autofill firing immediately on
 * page load. `networkidle` reliably lands after the JS bundle + hydration
 * have settled, at the cost of being slower than a real user would ever
 * need to wait.
 */
export async function gotoAndWaitForHydration(page: Page, path: string) {
	await page.goto(path);
	await page.waitForLoadState("networkidle");
}
