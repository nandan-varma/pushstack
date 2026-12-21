import type { CloudflareConfig } from "cf/config";
import * as entrypoint from "./src/server.ts" with { type: "cf-worker" };

export default {
	worker: {
		name: "pushstack-docs",
		compatibilityDate: "2026-12-17",
		entrypoint,
		domains: ["docs.git.nandan.fyi"],
		observability: { enabled: true },
		assets: {
			runWorkerFirst: ["/api/search"],
		},
	},
} satisfies CloudflareConfig;
