/**
 * @vitest-environment node
 *
 * Request limits for /api/v3 and git smart HTTP: GitHub's X-RateLimit-* headers,
 * the 403 body, per-user vs per-IP keying, window rollover, fail-open, and
 * GET /rate_limit. The limiter is backed by Workers Rate Limiting bindings
 * (the Node shim enforces the same fixed-window contract); app data is still
 * the real dispatcher and git handler over pglite.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("#/server/rate-limit-config", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../rate-limit-config")>();
	const scaled = (
		key: keyof typeof actual.RATE_LIMIT_POLICIES,
		limit: number,
	) => ({ ...actual.RATE_LIMIT_POLICIES[key], limit });
	return {
		...actual,
		RATE_LIMIT_POLICIES: {
			...actual.RATE_LIMIT_POLICIES,
			apiAnonymous: scaled("apiAnonymous", 3),
			apiAuthenticated: scaled("apiAuthenticated", 4),
			apiWrite: scaled("apiWrite", 2),
			gitAnonymous: scaled("gitAnonymous", 2),
			gitAuthenticated: scaled("gitAuthenticated", 3),
			gitWrite: scaled("gitWrite", 1),
		},
	};
});
vi.mock("#/db", async () => ({
	db: await (await import("../../test/pglite-db")).createTestDb(),
}));
vi.mock("@tanstack/react-start", () => import("../../test/server-test-utils"));
vi.mock(
	"#/server/session",
	async () => (await import("../../test/app-harness")).sessionModule,
);

const { createUsers, signIn } = await import("../../test/app-harness");
const { handleApiRequest } = await import("../api");
const { serveGitRequest } = await import("../git-http");
const { createRepository } = await import("../repositories");
const { mintToken } = await import("../../test/api-client");
const perfLog = await import("../perf-log");

interface RateLimitBody {
	resources: {
		core: { limit: number; used: number; remaining: number; reset: number };
		core_write: { limit: number; used: number };
	};
	rate?: unknown;
}

async function json<T = Record<string, unknown>>(
	response: Response,
): Promise<T> {
	return (await response.json()) as T;
}
const { resetRateLimitMemory } = await import("../rate-limit");
const { enforceRateLimits, getTestRateLimitBinding, resetRateLimiters } =
	await import("../../test/cloudflare-workers");

const users = await createUsers("alice", "bob");
const API = "http://localhost:3000/api/v3";
const GIT = "http://localhost:3000";

let alice: string;
let bob: string;

function api(
	path: string,
	init: RequestInit & { ip?: string; token?: string } = {},
) {
	const headers = new Headers(init.headers);
	if (init.ip) headers.set("cf-connecting-ip", init.ip);
	if (init.token) headers.set("authorization", `token ${init.token}`);
	return handleApiRequest(new Request(`${API}${path}`, { ...init, headers }));
}

beforeAll(async () => {
	alice = await mintToken(users.alice, ["repo:write"]);
	bob = await mintToken(users.bob, ["repo:write"]);
	signIn(users.alice);
	await createRepository({ data: { name: "pub", visibility: "public" } });
});

beforeEach(() => {
	resetRateLimiters();
	resetRateLimitMemory();
	enforceRateLimits();
});

describe("/api/v3 limits", () => {
	it("sends GitHub's headers on every response and counts down", async () => {
		const first = await api("/users/alice", { ip: "1.1.1.1" });
		expect(first.status).toBe(200);
		expect(first.headers.get("x-ratelimit-limit")).toBe("3");
		expect(first.headers.get("x-ratelimit-remaining")).toBe("2");
		expect(first.headers.get("x-ratelimit-used")).toBe("1");
		expect(first.headers.get("x-ratelimit-resource")).toBe("core");
		const reset = Number(first.headers.get("x-ratelimit-reset"));
		expect(reset).toBeGreaterThan(Date.now() / 1000);

		const missing = await api("/users/nobody", { ip: "1.1.1.1" });
		expect(missing.status).toBe(404);
		expect(missing.headers.get("x-ratelimit-remaining")).toBe("1");
	});

	it("403s an anonymous IP over its limit with GitHub's body", async () => {
		for (let i = 0; i < 3; i++) {
			expect((await api("/users/alice", { ip: "2.2.2.2" })).status).toBe(200);
		}
		const refused = await api("/users/alice", { ip: "2.2.2.2" });
		expect(refused.status).toBe(403);
		expect(refused.headers.get("x-ratelimit-remaining")).toBe("0");
		expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(0);
		const body = await json<{ message: string; documentation_url: string }>(
			refused,
		);
		expect(body.message).toBe("API rate limit exceeded for 2.2.2.2.");
		expect(body.documentation_url).toContain("docs.github.com");
		expect((await api("/users/alice", { ip: "3.3.3.3" })).status).toBe(200);
	});

	it("keys authenticated callers by user, not by shared IP", async () => {
		for (let i = 0; i < 4; i++) {
			expect((await api("/user", { ip: "9.9.9.9", token: alice })).status).toBe(
				200,
			);
		}
		const aliceRefused = await api("/user", { ip: "9.9.9.9", token: alice });
		expect(aliceRefused.status).toBe(403);
		expect((await json<{ message: string }>(aliceRefused)).message).toBe(
			"API rate limit exceeded for user ID alice-id.",
		);
		const bobOk = await api("/user", { ip: "9.9.9.9", token: bob });
		expect(bobOk.status).toBe(200);
		expect(bobOk.headers.get("x-ratelimit-limit")).toBe("4");
		expect((await api("/users/alice", { ip: "9.9.9.9" })).status).toBe(200);
	});

	it("gives mutating calls their own per-user bucket", async () => {
		const create = (title: string) =>
			api("/repos/alice/pub/issues", {
				method: "POST",
				token: alice,
				body: JSON.stringify({ title }),
			});
		expect((await create("a")).status).toBe(201);
		const second = await create("b");
		expect(second.status).toBe(201);
		expect(second.headers.get("x-ratelimit-limit")).toBe("2");
		expect((await create("c")).status).toBe(403);
		expect((await api("/user", { token: alice })).status).toBe(200);
	});

	it("meters pull request writes in the write bucket", async () => {
		const merge = await api("/repos/alice/pub/pulls/1/merge", {
			method: "PUT",
			token: alice,
			body: "{}",
		});
		expect(merge.headers.get("x-ratelimit-limit")).toBe("2");
		const read = await api("/repos/alice/pub/pulls", { token: alice });
		expect(read.headers.get("x-ratelimit-limit")).toBe("4");
	});

	it("refuses a known-exhausted caller from memory, without calling the binding again", async () => {
		for (let i = 0; i < 3; i++) await api("/users/alice", { ip: "5.5.5.5" });
		expect((await api("/users/alice", { ip: "5.5.5.5" })).status).toBe(403);
		const callsAfterDenial =
			getTestRateLimitBinding("RL_API_ANONYMOUS").calls.length;
		const denied = await api("/users/alice", { ip: "5.5.5.5" });
		expect(denied.status).toBe(403);
		expect(denied.headers.get("x-ratelimit-remaining")).toBe("0");
		expect(Number(denied.headers.get("retry-after"))).toBeGreaterThan(0);
		expect(getTestRateLimitBinding("RL_API_ANONYMOUS").calls).toHaveLength(
			callsAfterDenial,
		);
	});

	it("never returns handler output for an over-limit read that ran concurrently", async () => {
		for (let i = 0; i < 3; i++)
			await api("/repos/alice/pub", { ip: "6.6.6.6" });
		resetRateLimitMemory();
		const refused = await api("/repos/alice/pub", { ip: "6.6.6.6" });
		expect(refused.status).toBe(403);
		expect((await json<{ message: string }>(refused)).message).toContain(
			"rate limit exceeded",
		);
	});

	it("starts a new window once the old one has elapsed", async () => {
		for (let i = 0; i < 3; i++) await api("/users/alice", { ip: "4.4.4.4" });
		expect((await api("/users/alice", { ip: "4.4.4.4" })).status).toBe(403);
		const now = Date.now();
		const clock = vi.spyOn(Date, "now").mockReturnValue(now + 61_000);
		try {
			const again = await api("/users/alice", { ip: "4.4.4.4" });
			expect(again.status).toBe(200);
			expect(again.headers.get("x-ratelimit-used")).toBe("1");
		} finally {
			clock.mockRestore();
		}
	});

	it("fails open and logs when the limiter errors", async () => {
		const warn = vi.spyOn(perfLog, "logWarn").mockImplementation(() => {});
		getTestRateLimitBinding("RL_API_ANONYMOUS").failWith = new Error(
			"binding down",
		);
		const response = await api("/users/alice", { ip: "5.5.5.5" });
		expect(response.status).toBe(200);
		expect(response.headers.get("x-ratelimit-limit")).toBeNull();
		expect(warn).toHaveBeenCalledWith(
			"rate-limit",
			expect.stringContaining("failed"),
			expect.any(Error),
		);
		warn.mockRestore();
	});

	it("GET /rate_limit reports the buckets without counting itself", async () => {
		await api("/users/alice", { ip: "6.6.6.6" });
		const callsBefore =
			getTestRateLimitBinding("RL_API_ANONYMOUS").calls.length;
		for (let i = 0; i < 2; i++) {
			const response = await api("/rate_limit", { ip: "6.6.6.6" });
			const body = await json<RateLimitBody>(response);
			expect(response.status).toBe(200);
			expect(body.resources.core).toMatchObject({
				limit: 3,
				used: 1,
				remaining: 2,
			});
			expect(body.rate).toEqual(body.resources.core);
			expect(body.resources.core.reset).toBeGreaterThan(Date.now() / 1000);
			expect(response.headers.get("x-ratelimit-remaining")).toBe("2");
		}
		expect(getTestRateLimitBinding("RL_API_ANONYMOUS").calls).toHaveLength(
			callsBefore,
		);
		const authed = await json<RateLimitBody>(
			await api("/rate_limit", { token: bob }),
		);
		expect(authed.resources.core).toMatchObject({ limit: 4, used: 0 });
		expect(authed.resources.core_write.limit).toBe(2);
	});

	it("still answers /rate_limit when the budget is exhausted", async () => {
		for (let i = 0; i < 4; i++) await api("/users/alice", { ip: "7.7.7.7" });
		const response = await api("/rate_limit", { ip: "7.7.7.7" });
		expect(response.status).toBe(200);
		expect(
			(await json<{ resources: { core: { remaining: number } } }>(response))
				.resources.core.remaining,
		).toBe(0);
	});
});

describe("failed credentials", () => {
	it("cost a clean authenticated request exactly one limiter call", async () => {
		const response = await api("/user", { ip: "10.9.9.9", token: alice });
		expect(response.status).toBe(200);
		expect(getTestRateLimitBinding("RL_API_AUTHENTICATED").calls).toHaveLength(
			1,
		);
		expect(getTestRateLimitBinding("RL_AUTH_FAILURE").calls).toHaveLength(0);
	});

	it("are counted per IP and then refused before any lookup", async () => {
		const ip = "10.1.1.1";
		for (let i = 0; i < 2; i++) {
			expect((await api("/user", { ip, token: "pst_nope" })).status).toBe(401);
		}
		const refused = await api("/user", { ip, token: alice });
		expect(refused.status).toBe(403);
		expect((await json<{ message: string }>(refused)).message).toContain(ip);
		expect((await api("/users/alice", { ip })).status).toBe(200);
		expect((await api("/user", { ip: "10.1.1.2", token: alice })).status).toBe(
			200,
		);
	});

	it("also bound bad git credentials per IP", async () => {
		const bad = {
			authorization: `Basic ${btoa("x:pst_nope")}`,
			"cf-connecting-ip": "10.2.2.2",
		};
		const refs = () =>
			serveGitRequest(
				new Request(`${GIT}/alice/pub.git/info/refs?service=git-upload-pack`, {
					headers: bad,
				}),
			);
		expect((await refs()).status).toBe(401);
		expect((await refs()).status).toBe(401);
		expect((await refs()).status).toBe(403);
	});
});

describe("git smart HTTP limits", () => {
	const refs = (headers: Record<string, string> = {}) =>
		serveGitRequest(
			new Request(`${GIT}/alice/pub.git/info/refs?service=git-upload-pack`, {
				headers,
			}),
		);

	it("403s anonymous clones per IP with a plain-text body and headers", async () => {
		const ip = { "cf-connecting-ip": "8.8.8.8" };
		expect((await refs(ip)).status).toBe(200);
		const second = await refs(ip);
		expect(second.status).toBe(200);
		expect(second.headers.get("x-ratelimit-remaining")).toBe("0");
		expect(second.headers.get("x-ratelimit-resource")).toBe("git");
		const refused = await refs(ip);
		expect(refused.status).toBe(403);
		expect(refused.headers.get("content-type")).toContain("text/plain");
		expect(refused.headers.get("retry-after")).not.toBeNull();
		expect(await refused.text()).toContain(
			"API rate limit exceeded for 8.8.8.8",
		);
		expect((await refs({ "cf-connecting-ip": "8.8.4.4" })).status).toBe(200);
	});

	it("keys authenticated reads by user and meters pushes separately", async () => {
		const basic = (token: string) => ({
			authorization: `Basic ${btoa(`x:${token}`)}`,
			"cf-connecting-ip": "8.8.1.1",
		});
		for (let i = 0; i < 3; i++)
			expect((await refs(basic(alice))).status).toBe(200);
		expect((await refs(basic(alice))).status).toBe(403);
		expect((await refs(basic(bob))).status).toBe(200);

		const push = () =>
			serveGitRequest(
				new Request(`${GIT}/alice/pub.git/info/refs?service=git-receive-pack`, {
					headers: basic(alice),
				}),
			);
		expect((await push()).status).toBe(200);
		const refused = await push();
		expect(refused.status).toBe(403);
		expect(refused.headers.get("x-ratelimit-limit")).toBe("1");
	});
});
