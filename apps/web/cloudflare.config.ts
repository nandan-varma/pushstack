import { readFileSync } from "node:fs";
import { bindings, defineConfig, exports } from "cf/config";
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

function requiredEnv(name: string, mode: string | undefined): string {
	const value = process.env[name]?.trim();
	if (!value) {
		throw new Error(
			`${name} is required for mode "${mode ?? "default"}" (set it in the environment or .env)`,
		);
	}
	return value;
}

export default defineConfig(({ mode }) => {
	const production = mode === undefined || mode === "production";
	const betterAuthUrl = production
		? "https://git.nandan.fyi"
		: requiredEnv("BETTER_AUTH_URL", mode);
	const resendEmailFrom = production
		? (process.env.RESEND_EMAIL_FROM ?? "pushstack@nandanvarma.com")
		: requiredEnv("RESEND_EMAIL_FROM", mode);
	return {
		worker: {
			name: production ? "pushstack" : "pushstack-staging",
			compatibilityDate: "2026-12-17",
			compatibilityFlags: ["global_fetch_strictly_public"],
			entrypoint,
			domains: [production ? "git.nandan.fyi" : "pushstack-staging.nandan.fyi"],
			observability: { enabled: true },
			limits: { cpuMs: 30_000 },
			exports: { RepoStore: exports.durableObject({ storage: "sqlite" }) },
			env: {
				// Staging has its own database (pushstack_staging) behind its own
				// Hyperdrive config, never production's.
				HYPERDRIVE: bindings.hyperdrive({
					id: production
						? "80e403e77bff48d1a4775b78dc67b1bf"
						: "051855701c3c41239407dd80dc18fb7e",
				}),
				STORAGE: bindings.r2({
					name: production ? "pushstack" : "pushstack-staging",
				}),
				BETTER_AUTH_SECRET: bindings.secret(),
				RESEND_API_KEY: bindings.secret(),
				BETTER_AUTH_URL: bindings.text(betterAuthUrl),
				RESEND_EMAIL_FROM: bindings.text(resendEmailFrom),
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
