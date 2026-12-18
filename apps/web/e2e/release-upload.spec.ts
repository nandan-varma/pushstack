import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import {
	deleteTestUser,
	gotoAndWaitForHydration,
	verifyUserEmail,
} from "./helpers";

test("publishes and downloads a multipart release asset under CSP", async ({
	page,
}) => {
	test.setTimeout(90_000);
	const timestamp = Date.now();
	const username = `releasetest${timestamp}`;
	const email = `pushstack.release.test.${timestamp}@gmail.com`;
	const password = "SecurePassword123!";
	const repoName = "asset-test";
	const repoPath = `/${username}/${repoName}`;
	let createdRepo = false;

	try {
		await gotoAndWaitForHydration(page, "/signup");
		await page.locator("#name").fill("Release Test");
		await page.locator("#username").fill(username);
		await page.locator("#email").fill(email);
		await page.locator("#password").fill(password);
		await page.locator("#confirmPassword").fill(password);
		await page.locator('button[type="submit"]').click();
		await expect(page.locator("h1")).toContainText("Check your email");
		await verifyUserEmail(email);

		await gotoAndWaitForHydration(page, "/login");
		await page.locator("#identifier").fill(email);
		await page.locator("#password").fill(password);
		await page.locator('button[type="submit"]').click();
		await expect(page).toHaveURL("/dashboard", { timeout: 15_000 });

		await gotoAndWaitForHydration(page, "/new");
		await page.locator("#name").fill(repoName);
		await page.getByRole("checkbox", { name: /Add a README file/ }).check();
		await page.locator('button[type="submit"]').click();
		await expect(page).toHaveURL(repoPath, { timeout: 15_000 });
		createdRepo = true;

		const violations: string[] = [];
		page.on("console", (message) => {
			const text = message.text();
			if (/content.security.policy|violates.*connect-src/i.test(text))
				violations.push(text);
		});
		const form = await page.goto(`${repoPath}/releases/new`);
		if (!form) throw new Error("No response for the release form");
		const enforced = await form.headerValue("content-security-policy");
		const policy =
			enforced ??
			(await form.headerValue("content-security-policy-report-only"));
		if (process.env.E2E_BASE_URL) expect(enforced).not.toBeNull();
		expect(
			policy
				?.split(";")
				.map((rule) => rule.trim())
				.find((rule) => rule.startsWith("connect-src ")),
		).toBe("connect-src 'self'");
		await page.waitForLoadState("networkidle");
		await page.locator("#release-tag").fill("v1");
		await page.getByLabel("Release title").fill("Multipart release");

		const partBytes = 8 * 1024 * 1024;
		const payload = Buffer.alloc(partBytes + 1234, 42);
		payload.fill(19, partBytes);
		const name = "multipart.bin";
		await page.locator('input[type="file"]').setInputFiles({
			name,
			mimeType: "application/octet-stream",
			buffer: payload,
		});

		const uploads: Array<
			Promise<{ url: string; status: number; size: number }>
		> = [];
		page.on("response", (response) => {
			const request = response.request();
			if (
				request.method() === "PUT" &&
				request.url().includes("/releases/assets/")
			) {
				uploads.push(
					request.sizes().then(({ requestBodySize }) => ({
						url: request.url(),
						status: response.status(),
						size: requestBodySize,
					})),
				);
			}
		});
		await page.getByRole("button", { name: "Publish release" }).click();
		await expect(page).toHaveURL(`${repoPath}/releases/tag/v1`, {
			timeout: 30_000,
		});

		const uploaded = await Promise.all(uploads);
		expect(uploaded).toEqual([
			{
				url: expect.stringMatching(/\/parts\/1$/),
				status: 200,
				size: partBytes,
			},
			{ url: expect.stringMatching(/\/parts\/2$/), status: 200, size: 1234 },
		]);
		for (const part of uploaded)
			expect(new URL(part.url).origin).toBe(new URL(page.url()).origin);

		const downloadReady = page.waitForEvent("download");
		await page.getByRole("link", { name: new RegExp(name) }).click();
		const download = await downloadReady;
		const downloaded = await download.path();
		expect((await readFile(downloaded)).equals(payload)).toBe(true);
		// Dev tooling can violate the report-only script policy. An enforced
		// staging policy must have no violations at all.
		expect(
			enforced
				? violations
				: violations.filter((text) => text.includes("connect-src")),
		).toEqual([]);
	} finally {
		try {
			if (createdRepo) {
				await gotoAndWaitForHydration(page, `${repoPath}/settings`);
				await page
					.getByPlaceholder(`Type "${repoName}" to confirm`)
					.fill(repoName);
				await page.getByRole("button", { name: "Delete repository" }).click();
				await expect(page).toHaveURL("/repositories", { timeout: 15_000 });
			}
		} finally {
			await deleteTestUser(email);
		}
	}
});
