import type { CloudflareConfig } from "cf/config";

export default {
	worker: {
		name: "pushstack-docs",
		compatibilityDate: "2026-12-17",
		entrypoint: "@tanstack/react-start/server-entry",
		domains: ["docs.git.nandan.fyi"],
		observability: { enabled: true },
		assets: {
			runWorkerFirst: ["/api/search"],
		},
	},
} satisfies CloudflareConfig;
