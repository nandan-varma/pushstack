/**
 * Request and Better Auth rate limits backed by Workers Rate Limiting bindings.
 *
 * Each binding enforces a fixed window per Cloudflare location (60 s except
 * Better Auth's 10 s sensitive-route rule). Bindings are approximate and do
 * not return a count or reset time, so the RateStatus fields reported in
 * /api/v3 headers and GET /rate_limit are a per-isolate estimate of the
 * current window; only binding success/failure is authoritative for refusing
 * requests. Binding errors fail open with a warning: abuse mitigation must not
 * turn a binding outage into an outage, except callers (OAuth/device) that
 * deliberately refuse when hitRateLimit returns null.
 */
import { env } from "cloudflare:workers";
import { logWarn } from "./perf-log";
import {
	authRateLimitPolicyKey,
	RATE_LIMIT_POLICIES,
	type RateLimitIdentityKind,
	type RateLimitPolicy,
	type RateLimitResource,
	requestRateLimitPolicyKey,
} from "./rate-limit-config";

export type { RateLimitResource };

export interface RateStatus {
	resource: RateLimitResource;
	limit: number;
	used: number;
	remaining: number;
	/** Epoch seconds at which the window ends. */
	reset: number;
	exceeded: boolean;
	identity: string;
}

interface RateIdentity {
	kind: RateLimitIdentityKind;
	id: string;
}

interface RateLimitBinding {
	limit(options: {
		key: string;
		delta?: number;
	}): Promise<{ success: boolean }>;
}

function bindingFor(policy: RateLimitPolicy): RateLimitBinding | undefined {
	const bindings = env as unknown as Record<string, unknown>;
	const binding = bindings[policy.binding];
	if (!binding || typeof binding !== "object") return undefined;
	const limit = (binding as { limit?: unknown }).limit;
	if (typeof limit !== "function") return undefined;
	return binding as RateLimitBinding;
}

/**
 * Per-isolate window estimate, used only to fill used/remaining/reset in
 * RateStatus. The Workers binding itself decides whether a request is allowed.
 */
interface WindowEstimate {
	windowStartMs: number;
	count: number;
}

const ESTIMATE_MAX = 5_000;
const estimates = new Map<string, WindowEstimate>();

function liveEstimate(
	key: string,
	periodMs: number,
	now: number,
): WindowEstimate | undefined {
	const estimate = estimates.get(key);
	if (!estimate) return undefined;
	if (now - estimate.windowStartMs < periodMs) return estimate;
	estimates.delete(key);
	return undefined;
}

function recordEstimate(
	key: string,
	periodMs: number,
	now: number,
	amount: number,
): WindowEstimate {
	let estimate = liveEstimate(key, periodMs, now);
	if (!estimate) {
		estimate = { windowStartMs: now, count: 0 };
	}
	estimate.count += amount;
	estimates.delete(key);
	estimates.set(key, estimate);
	while (estimates.size > ESTIMATE_MAX) {
		const oldest = estimates.keys().next().value;
		if (oldest === undefined) break;
		estimates.delete(oldest);
	}
	return estimate;
}

/**
 * The client IP: Cloudflare's single-value `CF-Connecting-IP` header
 * (client-supplied copies are stripped by the edge). A request without one
 * shares an "unknown" bucket rather than being unlimited.
 */
function clientIp(request: Request): string {
	return request.headers.get("cf-connecting-ip")?.trim() || "unknown";
}

/**
 * IPs that failed credentials recently on THIS instance. Only they pay the
 * limiter check before authenticating, so clean requests stay at one binding
 * call. Bounded; a flood from many instances is still counted (and hinted) on
 * each instance it reaches.
 */
const FAILURE_HINT_TTL_MS = 5 * 60_000;
const FAILURE_HINT_MAX = 5_000;
const recentFailures = new Map<string, number>();

function hintFailure(ip: string): void {
	recentFailures.delete(ip);
	recentFailures.set(ip, Date.now() + FAILURE_HINT_TTL_MS);
	while (recentFailures.size > FAILURE_HINT_MAX) {
		const oldest = recentFailures.keys().next().value;
		if (oldest === undefined) break;
		recentFailures.delete(oldest);
	}
}

function recentlyFailed(ip: string): boolean {
	const expires = recentFailures.get(ip);
	if (expires === undefined) return false;
	if (expires > Date.now()) return true;
	recentFailures.delete(ip);
	return false;
}

export function identityFor(
	request: Request,
	userId: string | null,
): RateIdentity {
	return userId
		? { kind: "user", id: userId }
		: { kind: "ip", id: clientIp(request) };
}

const describeIdentity = (who: RateIdentity) =>
	who.kind === "user" ? `user ID ${who.id}` : who.id;

const bucketKey = (resource: RateLimitResource, who: RateIdentity) =>
	`gh:${resource}:${who.kind}:${who.id}`;

/**
 * Buckets this instance has seen over their limit, with the window's reset
 * (epoch seconds). Counting only grows within a window, so denying from this
 * memory until reset avoids hammering the binding for a bucket that is already
 * over its limit. Bounded; entries lapse at their reset.
 */
const EXHAUSTED_MAX = 5_000;
const exhaustedBuckets = new Map<string, number>();

function rememberExhausted(
	resource: RateLimitResource,
	who: RateIdentity,
	reset: number,
): void {
	const key = bucketKey(resource, who);
	exhaustedBuckets.delete(key);
	exhaustedBuckets.set(key, reset);
	while (exhaustedBuckets.size > EXHAUSTED_MAX) {
		const oldest = exhaustedBuckets.keys().next().value;
		if (oldest === undefined) break;
		exhaustedBuckets.delete(oldest);
	}
}

/** Test-only: forget the approximate window/exhaustion memory. */
export function resetRateLimitMemory(): void {
	estimates.clear();
	exhaustedBuckets.clear();
	recentFailures.clear();
}

/**
 * The exhausted bucket for `resource`/`who` if this instance already saw it
 * over its limit in the current window (no binding call), else null.
 */
export function knownExhausted(
	resource: RateLimitResource,
	who: RateIdentity,
): RateStatus | null {
	const key = bucketKey(resource, who);
	const reset = exhaustedBuckets.get(key);
	if (reset === undefined) return null;
	if (reset <= Math.floor(Date.now() / 1000)) {
		exhaustedBuckets.delete(key);
		return null;
	}
	const policy =
		RATE_LIMIT_POLICIES[requestRateLimitPolicyKey(resource, who.kind)];
	return {
		resource,
		limit: policy.limit,
		used: policy.limit,
		remaining: 0,
		reset,
		exceeded: true,
		identity: describeIdentity(who),
	};
}

/**
 * Count one request (or `amount` points: a GraphQL query's cost) against
 * `resource` for `who` and report the bucket.
 *
 * Fails open: this is abuse mitigation, not authorization, so a binding error
 * logs and serves the request (returns null). Callers with a brute-force threat
 * may still refuse a null outcome themselves.
 */
export async function hitRateLimit(
	resource: RateLimitResource,
	who: RateIdentity,
	amount = 1,
): Promise<RateStatus | null> {
	const policyKey = requestRateLimitPolicyKey(resource, who.kind);
	const policy = RATE_LIMIT_POLICIES[policyKey];
	const binding = bindingFor(policy);
	if (!binding) {
		logWarn(
			"rate-limit",
			`Rate limit binding ${policy.binding} is not configured; serving the request`,
		);
		return null;
	}
	const key = bucketKey(resource, who);
	try {
		const result = await binding.limit({ key, delta: amount });
		const now = Date.now();
		const periodMs = policy.period * 1000;
		const estimate = recordEstimate(key, periodMs, now, amount);
		const exceeded = !result.success;
		const used = exceeded ? policy.limit : estimate.count;
		const status: RateStatus = {
			resource,
			limit: policy.limit,
			used,
			remaining: exceeded ? 0 : Math.max(0, policy.limit - used),
			reset: Math.ceil((estimate.windowStartMs + periodMs) / 1000),
			exceeded,
			identity: describeIdentity(who),
		};
		if (exceeded) rememberExhausted(resource, who, status.reset);
		return status;
	} catch (error) {
		logWarn("rate-limit", "Request limiter failed; serving the request", error);
		return null;
	}
}

export async function peekRateLimits(
	resources: RateLimitResource[],
	who: RateIdentity,
): Promise<RateStatus[]> {
	const now = Date.now();
	return resources.map((resource) => {
		const policyKey = requestRateLimitPolicyKey(resource, who.kind);
		const policy = RATE_LIMIT_POLICIES[policyKey];
		const periodMs = policy.period * 1000;
		const key = bucketKey(resource, who);
		const estimate = liveEstimate(key, periodMs, now);
		const used = estimate?.count ?? 0;
		const resetMs = estimate
			? estimate.windowStartMs + periodMs
			: now + periodMs;
		return {
			resource,
			limit: policy.limit,
			used,
			remaining: Math.max(0, policy.limit - used),
			reset: Math.ceil(resetMs / 1000),
			exceeded: estimate ? estimate.count > policy.limit : false,
			identity: describeIdentity(who),
		};
	});
}

export async function authFailuresExhausted(
	request: Request,
): Promise<RateStatus | null> {
	const who = identityFor(request, null);
	if (!recentlyFailed(who.id)) return null;
	return knownExhausted("auth-failure", who);
}

export function recordAuthFailure(
	request: Request,
): Promise<RateStatus | null> {
	const who = identityFor(request, null);
	hintFailure(who.id);
	return hitRateLimit("auth-failure", who);
}

interface RateLimitRule {
	/** Window length in seconds. */
	window: number;
	/** Requests allowed per window. */
	max: number;
}

interface RateLimitDecision {
	allowed: boolean;
	/** Seconds until the caller may retry; `null` when allowed. */
	retryAfter: number | null;
}

interface RateLimitStorage {
	consume(key: string, rule: RateLimitRule): Promise<RateLimitDecision>;
}

/**
 * Better Auth's custom storage, mapped onto the fixed Workers Rate Limiting
 * bindings. Better Auth passes its configured rules (default 20/60s, plus its
 * 3/10s sign-in/sign-up and 3/60s recovery rules).
 */
export const rateLimitStorage: RateLimitStorage = {
	async consume(key, rule) {
		const policy = RATE_LIMIT_POLICIES[authRateLimitPolicyKey(rule)];
		const binding = bindingFor(policy);
		if (!binding) {
			logWarn(
				"rate-limit",
				`Rate limit binding ${policy.binding} is not configured; allowing auth request`,
			);
			return { allowed: true, retryAfter: null };
		}
		try {
			const { success } = await binding.limit({ key: `auth:${key}` });
			return success
				? { allowed: true, retryAfter: null }
				: { allowed: false, retryAfter: rule.window };
		} catch (error) {
			logWarn(
				"rate-limit",
				"Better Auth rate limiter failed; allowing the request",
				error,
			);
			return { allowed: true, retryAfter: null };
		}
	},
};

export function rateLimitHeaders(status: RateStatus): Record<string, string> {
	const headers: Record<string, string> = {
		"X-RateLimit-Limit": String(status.limit),
		"X-RateLimit-Remaining": String(status.remaining),
		"X-RateLimit-Reset": String(status.reset),
		"X-RateLimit-Used": String(status.used),
		"X-RateLimit-Resource":
			status.resource === "git" || status.resource === "git-write"
				? "git"
				: status.resource === "graphql"
					? "graphql"
					: "core",
	};
	if (status.exceeded) {
		headers["Retry-After"] = String(
			Math.max(1, status.reset - Math.floor(Date.now() / 1000)),
		);
	}
	return headers;
}

export const rateLimitExceededMessage = (status: RateStatus) =>
	`API rate limit exceeded for ${status.identity}.`;
