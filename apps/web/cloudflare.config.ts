import { readFileSync } from "node:fs";
import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/server.ts" with { type: "cf-worker" };

interface RateLimitPolicy {
	binding: string;
	namespace: string;
	limit: number;
	period: 10 | 60;
}

// Read (rather than import) so the Cloudflare Vite plugin does not treat this
// shared app file as a config-only dependency and deny serving it in dev.
const RATE_LIMIT_POLICIES: Record<string, RateLimitPolicy> = JSON.parse(
	readFileSync(
		new URL("./src/server/rate-limit-policies.json", import.meta.url),
		"utf8",
	),
);

export default defineConfig(({ mode }) => {
	const production = mode === "production";
	return {
		worker: {
			name: "pushstack",
			compatibilityDate: "2026-12-17",
			compatibilityFlags: ["global_fetch_strictly_public"],
			entrypoint,
			domains: production ? ["git.nandan.fyi"] : [],
			observability: { enabled: true },
			limits: { cpuMs: 30_000 },
			env: {
				HYPERDRIVE: bindings.hyperdrive({
					id: "80e403e77bff48d1a4775b78dc67b1bf",
				}),
				STORAGE: bindings.r2({
					name: production ? "pushstack" : "pushstack-staging",
				}),
				BETTER_AUTH_SECRET: bindings.secret(),
				RESEND_API_KEY: bindings.secret(),
				BETTER_AUTH_URL: bindings.text(
					production
						? "https://git.nandan.fyi"
						: (process.env.BETTER_AUTH_URL ?? "http://localhost:3000"),
				),
				RESEND_EMAIL_FROM: bindings.text(
					process.env.RESEND_EMAIL_FROM ?? "pushstack@nandanvarma.com",
				),
				EMAIL_MODE: bindings.text(production ? "send" : "log"),
				...Object.fromEntries(
					Object.values(RATE_LIMIT_POLICIES).map((policy) => [
						policy.binding,
						bindings.rateLimit({
							namespace: policy.namespace,
							simple: { limit: policy.limit, period: policy.period },
						}),
					]),
				),
			},
		},
	};
});
