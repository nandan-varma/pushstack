import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

export default defineConfig({
	plugins: [react()],
	resolve: {
		tsconfigPaths: true,
		// App code imports Workers bindings from "cloudflare:workers"; Node
		// Vitest has no workerd, so route it to an in-memory binding fake.
		alias: [
			{
				find: /^cloudflare:workers$/,
				replacement: fileURLToPath(
					new URL("./src/test/cloudflare-workers.ts", import.meta.url),
				),
			},
		],
	},
	test: {
		// Each behavior-test worker boots Postgres WASM; bound memory and startup contention.
		maxWorkers: 2,
		globalSetup: ["./src/test/global-setup.ts"],
		environment: "jsdom",
		// src/db requires a URL at import; nothing connects until a query runs.
		env: {
			DATABASE_URL: "postgresql://test@localhost/test",
			EMAIL_MODE: "log",
		},
		setupFiles: ["./src/test/setup.ts"],
		globals: true,
		css: true,
		watch: false,
		include: ["src/**/*.{test,spec}.{js,mjs,cjs,ts,mts,cts,jsx,tsx}"],
		exclude: ["node_modules", "dist", "e2e", ".idea", ".git", ".cache"],
		coverage: {
			provider: "v8",
			reporter: ["text", "json", "html"],
			exclude: [
				"node_modules/",
				"src/test/",
				"**/*.d.ts",
				"**/*.config.*",
				"**/mockData",
				"routeTree.gen.ts",
				"e2e/**",
			],
		},
	},
});
