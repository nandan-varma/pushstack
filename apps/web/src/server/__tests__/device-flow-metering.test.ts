/**
 * @vitest-environment node
 *
 * The approval page's server functions (`getDeviceAuthorization`,
 * `decideDeviceAuthorization`) against pglite: every user-code attempt is
 * counted per signed-in user and per client IP, a refusal is a 429 with
 * Retry-After, and an uncountable attempt is refused (fail closed).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const http = vi.hoisted(() => ({
	request: new Request("https://git.test/login/device", {
		headers: { "cf-connecting-ip": "9.9.9.9" },
	}),
	status: undefined as number | undefined,
	headers: {} as Record<string, string>,
}));

vi.mock("#/db", async () => ({
	db: await (await import("../../test/pglite-db")).createTestDb(),
}));
vi.mock("@tanstack/react-start", () => import("../../test/server-test-utils"));
vi.mock("@tanstack/react-start/server", () => ({
	getRequest: () => http.request,
	setResponseStatus: (status: number) => {
		http.status = status;
	},
	setResponseHeader: (name: string, value: string) => {
		http.headers[name] = value;
	},
}));
vi.mock("#/server/session", () =>
	import("../../test/app-harness").then((h) => h.sessionModule),
);

const { signIn } = await import("../../test/app-harness");
const { RATE_LIMIT_POLICIES } = await import("#/server/rate-limit-config");
const { getDeviceAuthorization, decideDeviceAuthorization } = await import(
	"../device-flow"
);
const { enforceRateLimits, getTestRateLimitBinding, resetRateLimiters } =
	await import("../../test/cloudflare-workers");

const USER_LIMIT = RATE_LIMIT_POLICIES.deviceUserCodeUser.limit;
const IP_LIMIT = RATE_LIMIT_POLICIES.deviceUserCodeIp.limit;

const user = (id: string) => ({
	id,
	kind: "user" as const,
	username: id,
	login: id,
	name: id,
	email: `${id}@example.com`,
});

const lookup = (userCode = "BCDF-MGLX") =>
	getDeviceAuthorization({ data: { userCode } });

beforeEach(() => {
	resetRateLimiters();
	enforceRateLimits();
	http.status = undefined;
	http.headers = {};
	http.request = new Request("https://git.test/login/device", {
		headers: { "cf-connecting-ip": "9.9.9.9" },
	});
	signIn(user("alice-id"));
});

describe("user-code attempt metering", () => {
	it("answers a lookup under the per-user limit with no refusal", async () => {
		await expect(lookup()).resolves.toBeNull();
		expect(http.status).toBeUndefined();
	});

	it("refuses lookups past the per-user limit with 429 and Retry-After", async () => {
		for (let i = 0; i < USER_LIMIT; i++) {
			await lookup();
		}
		await expect(lookup()).rejects.toThrow(/Too many code attempts/);
		expect(http.status).toBe(429);
		expect(Number(http.headers["Retry-After"])).toBeGreaterThan(0);
	});

	it("counts decisions too, so approving or denying cannot be used to guess", async () => {
		for (let i = 0; i < USER_LIMIT; i++) {
			await decideDeviceAuthorization({
				data: { userCode: "BCDF-MGLX", approve: true },
			}).catch(() => undefined); // unknown code: the attempt still counts
		}
		await expect(
			decideDeviceAuthorization({
				data: { userCode: "BCDF-MGLX", approve: true },
			}),
		).rejects.toThrow(/Too many code attempts/);
		expect(http.status).toBe(429);
	});

	it("refuses a new user from an address whose per-IP limit is spent", async () => {
		const accounts = ["u1", "u2", "u3"];
		for (let i = 0; i < IP_LIMIT; i++) {
			signIn(user(accounts[i % accounts.length] as string));
			await lookup();
		}
		signIn(user("u4"));
		await expect(lookup()).rejects.toThrow(/Too many code attempts/);
		expect(http.status).toBe(429);
	});

	it("fails closed: an attempt the rate limiter cannot count is refused", async () => {
		getTestRateLimitBinding("RL_DEVICE_USER_CODE_USER").failWith = new Error(
			"rate limiter unavailable",
		);
		await expect(lookup()).rejects.toThrow(/Too many code attempts/);
		expect(http.status).toBe(429);
	});
});
