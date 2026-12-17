import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const cloudflareWorkersAlias = [
	{
		find: /^cloudflare:workers$/,
		replacement: fileURLToPath(
			new URL("./src/test/cloudflare-workers.ts", import.meta.url),
		),
	},
];

// Smoke tests with real clients (scripts/smoke/): native git, and the stock gh
// CLI over loopback HTTPS. Run with `pnpm smoke:git`. Kept out of the unit
// suite, which never depends on a native git or gh binary.
export default defineConfig({
	resolve: {
		tsconfigPaths: true,
		alias: cloudflareWorkersAlias,
	},
	test: {
		environment: "node",
		include: ["scripts/smoke/**/*.smoke.test.ts"],
		fileParallelism: false,
		testTimeout: 60_000,
		watch: false,
	},
});
