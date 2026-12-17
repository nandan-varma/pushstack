/**
 * Workers Rate Limiting policies: one binding per bucket, all 60-second windows
 * except Better Auth's own 10-second sensitive-route rule. The limits are
 * Cloudflare's per-location approximations (the binding counts and enforces
 * them; the app only reports the configured ceiling and an approximate
 * used/remaining snapshot).
 *
 * The ceilings live in rate-limit-policies.json because cloudflare.config.ts
 * reads that data file directly for the binding declarations without importing
 * an app module (the Cloudflare Vite plugin treats config imports as
 * config-only and denies serving them at dev time).
 */
import policies from "./rate-limit-policies.json";

export type RateLimitResource =
	| "core"
	| "core-write"
	| "graphql"
	| "git"
	| "git-write"
	| "auth-failure"
	| "oauth-token-ip"
	| "oauth-token-client"
	| "device-code"
	| "device-user-code"
	| "fork";

export type RateLimitIdentityKind = "user" | "ip";

export interface RateLimitPolicy {
	binding: string;
	/** Positive integer string; unique per binding within the Cloudflare account. */
	namespace: string;
	limit: number;
	period: 10 | 60;
}

export const RATE_LIMIT_POLICIES = policies as Readonly<
	Record<keyof typeof policies, RateLimitPolicy>
>;

export type RateLimitPolicyKey = keyof typeof RATE_LIMIT_POLICIES;

export function requestRateLimitPolicyKey(
	resource: RateLimitResource,
	kind: RateLimitIdentityKind,
): RateLimitPolicyKey {
	switch (resource) {
		case "core":
			return kind === "user" ? "apiAuthenticated" : "apiAnonymous";
		case "core-write":
			return "apiWrite";
		// GraphQL points use the authenticated API budget; query cost is delta.
		case "graphql":
			return "apiAuthenticated";
		case "git":
			return kind === "user" ? "gitAuthenticated" : "gitAnonymous";
		case "git-write":
			return "gitWrite";
		case "auth-failure":
			return "authFailure";
		case "oauth-token-ip":
			return "oauthTokenIp";
		case "oauth-token-client":
			return "oauthTokenClient";
		case "device-code":
			return "deviceCode";
		case "device-user-code":
			return kind === "user" ? "deviceUserCodeUser" : "deviceUserCodeIp";
		case "fork":
			return "fork";
	}
}

export const AUTH_RATE_LIMIT_WINDOW_SECONDS = RATE_LIMIT_POLICIES.auth.period;
export const AUTH_RATE_LIMIT_MAX = RATE_LIMIT_POLICIES.auth.limit;

/** Maps Better Auth's configured rule (its default special rules included). */
export function authRateLimitPolicyKey(rule: {
	window: number;
	max: number;
}): RateLimitPolicyKey {
	if (rule.window === 10 && rule.max === 3) return "authSensitive";
	if (rule.window === 60 && rule.max === 3) return "authRecovery";
	if (rule.window === 60 && rule.max === AUTH_RATE_LIMIT_MAX) return "auth";
	throw new Error(
		`No Workers Rate Limiting binding configured for ${rule.max} requests per ${rule.window}s`,
	);
}
