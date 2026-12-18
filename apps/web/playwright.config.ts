import path from "node:path";
import { defineConfig, devices } from "@playwright/test";

const remoteBaseURL = process.env.E2E_BASE_URL;
const baseURL = remoteBaseURL ?? "http://localhost:3000";
process.env.PUSHSTACK_LOCAL_DIR ??= path.resolve(".pushstack-local/e2e");

export default defineConfig({
	testDir: "./e2e",

	/* All specs share one dev server, one real DB, and one auth rate limiter
	 * (20 req/60s in src/lib/auth.ts) — running workers in parallel causes
	 * cross-file request contention (rate-limit false positives) and lets
	 * client hydration lag behind test input under CPU load. Serial keeps
	 * this suite deterministic. */
	fullyParallel: false,
	workers: 1,

	forbidOnly: !!process.env.CI,

	retries: process.env.CI ? 2 : 0,

	reporter: "html",

	use: {
		baseURL,

		trace: "on-first-retry",

		screenshot: "only-on-failure",
	},

	projects: [
		{
			name: "chromium",
			use: { ...devices["Desktop Chrome"] },
		},
	],

	webServer: remoteBaseURL
		? undefined
		: {
				command: "pnpm dev:local",
				url: baseURL,
				reuseExistingServer: false,
				timeout: 120 * 1000,
			},
});
