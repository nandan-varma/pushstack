/**
 * GitHub-style request limits for `/api/v3`: the per-request metering the
 * dispatcher applies (user when authenticated, client IP otherwise; mutating
 * calls have their own per-user bucket) and `GET /rate_limit`, which reports
 * the buckets without counting itself.
 */
import {
	authFailuresExhausted,
	hitRateLimit,
	identityFor,
	knownExhausted,
	peekRateLimits,
	type RateStatus,
	rateLimitExceededMessage,
	rateLimitHeaders,
	recordAuthFailure,
} from "../rate-limit";
import { type ApiContext, authenticateRequest, type Caller } from "./auth";
import { ApiError, json } from "./http";

const READ_METHODS = new Set(["GET", "HEAD"]);

/** Thrown when the limit is exhausted; carries the status for the headers. */
export class RateLimitedError extends ApiError {
	constructor(readonly rate: RateStatus) {
		super(403, rateLimitExceededMessage(rate));
	}
}

/** The metered bucket for this request. */
function meterTarget(request: Request, caller: Caller | null) {
	const who = identityFor(request, caller?.userId ?? null);
	const resource =
		caller && !READ_METHODS.has(request.method) ? "core-write" : "core";
	return { who, resource } as const;
}

/**
 * Refuse, without calling the limiter binding again, a caller whose bucket
 * this instance already saw exhausted in the current window.
 */
export function denyIfKnownExhausted(
	request: Request,
	caller: Caller | null,
): void {
	const { who, resource } = meterTarget(request, caller);
	const rate = knownExhausted(resource, who);
	if (rate) throw new RateLimitedError(rate);
}

/** Whether a request's handler may run while its count is in flight. */
export const canOverlapMetering = (request: Request): boolean =>
	READ_METHODS.has(request.method);

/**
 * Count this request. Returns the bucket (null when the limiter failed open)
 * and throws {@link RateLimitedError} when it is over its limit.
 */
export async function meterApiRequest(
	request: Request,
	caller: Caller | null,
): Promise<RateStatus | null> {
	const { who, resource } = meterTarget(request, caller);
	const rate = await hitRateLimit(resource, who);
	if (rate?.exceeded) throw new RateLimitedError(rate);
	return rate;
}

export function applyRateHeaders(
	response: Response,
	rate: RateStatus | null,
): Response {
	if (!rate) return response;
	for (const [name, value] of Object.entries(rateLimitHeaders(rate))) {
		response.headers.set(name, value);
	}
	return response;
}

const shape = ({ limit, used, remaining, reset }: RateStatus) => ({
	limit,
	used,
	remaining,
	reset,
});

/** `GET /rate_limit`: free to call, never counted. */
export async function getRateLimit(ctx: ApiContext): Promise<Response> {
	const who = identityFor(ctx.request, ctx.caller?.userId ?? null);
	const [core, git] = await peekRateLimits(["core", "git"], who);
	const resources = {
		core: shape(core as RateStatus),
		git: shape(git as RateStatus),
	};
	let writes: RateStatus | undefined;
	let graphql: RateStatus | undefined;
	if (ctx.caller) {
		[writes, graphql] = await peekRateLimits(["core-write", "graphql"], who);
	}
	return json(
		{
			resources: {
				...resources,
				...(writes && { core_write: shape(writes) }),
				...(graphql && { graphql: shape(graphql) }),
			},
			rate: resources.core,
		},
		200,
		rateLimitHeaders(core as RateStatus),
	);
}

/**
 * {@link authenticateRequest}, with failed credentials counted per client IP.
 * Once an IP has used its budget, requests carrying credentials are refused
 * before the token is even hashed and looked up, so guessing is bounded.
 */
export async function authenticateMetered(
	request: Request,
): Promise<Caller | null> {
	if (!request.headers.has("authorization")) return null;
	const exhausted = await authFailuresExhausted(request);
	if (exhausted) throw new RateLimitedError(exhausted);
	try {
		return await authenticateRequest(request);
	} catch (error) {
		if (error instanceof ApiError && error.status === 401) {
			await recordAuthFailure(request);
		}
		throw error;
	}
}
