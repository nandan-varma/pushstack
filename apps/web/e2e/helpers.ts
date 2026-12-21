import type { SQLInputValue } from "node:sqlite";
import type { Page } from "@playwright/test";
import { hashToken, TOKEN_PREFIX } from "../src/lib/token-scopes";
import { openLocalD1 } from "../src/test/d1-binding";

function withDatabase<T>(
	fn: (sqlite: ReturnType<typeof openLocalD1>["sqlite"]) => T,
): T {
	const localDir = process.env.PUSHSTACK_LOCAL_DIR;
	if (!localDir || process.env.E2E_BASE_URL) {
		throw new Error("These e2e fixtures require the local Playwright database");
	}
	const { sqlite } = openLocalD1(localDir);
	try {
		return fn(sqlite);
	} finally {
		sqlite.close();
	}
}

export function dbClient() {
	return async (strings: TemplateStringsArray, ...values: SQLInputValue[]) =>
		withDatabase((sqlite) => sqlite.prepare(strings.join("?")).all(...values));
}

export async function verifyUserEmail(email: string) {
	withDatabase((sqlite) =>
		sqlite
			.prepare('UPDATE "user" SET email_verified = 1 WHERE email = ?')
			.run(email),
	);
}

/** A `repo:write` personal access token for the user: git over HTTPS takes tokens only. */
export async function createTestToken(email: string): Promise<string> {
	const token = `${TOKEN_PREFIX}${crypto.randomUUID().replaceAll("-", "")}`;
	const tokenHash = await hashToken(token);
	withDatabase((sqlite) =>
		sqlite
			.prepare(
				`INSERT INTO tokens (user_id, name, token_hash, scopes)
				 SELECT id, 'e2e', ?, '["repo:write"]' FROM "user" WHERE email = ?`,
			)
			.run(tokenHash, email),
	);
	return token;
}

export async function deleteTestUser(email: string) {
	withDatabase((sqlite) => {
		sqlite
			.prepare(
				"DELETE FROM logins WHERE kind = 'user' AND ref_id IN (SELECT id FROM user WHERE email = ?)",
			)
			.run(email);
		sqlite.prepare('DELETE FROM "user" WHERE email = ?').run(email);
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

/**
 * Close a page once its requests have settled: closing mid-request aborts
 * them, which the dev server and the page both log as errors.
 */
export async function closeWhenIdle(page: Page) {
	await page.waitForLoadState("networkidle");
	await page.close();
}
