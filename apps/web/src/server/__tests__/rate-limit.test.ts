/**
 * @vitest-environment node
 *
 * Better Auth's rate-limit storage is backed by Workers Rate Limiting bindings
 * (the Node shim implements the same fixed-window success contract), not a
 * per-instance Map or Postgres counters. These tests exercise the storage's
 * mapping of Better Auth's rules and its fail-open behavior.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("#/db", async () => ({
	db: await (await import("../../test/pglite-db")).createTestDb(),
}));

const { enforceRateLimits, getTestRateLimitBinding, resetRateLimiters } =
	await import("../../test/cloudflare-workers");
const { resetRateLimitMemory, identityFor, rateLimitStorage } = await import(
	"../rate-limit"
);

beforeEach(() => {
	resetRateLimiters();
	resetRateLimitMemory();
	enforceRateLimits();
});

const AUTH_RULE = { window: 60, max: 20 };

describe("rateLimitStorage", () => {
	it("allows exactly max requests in a window, then refuses with a retryAfter", async () => {
		for (let attempt = 1; attempt <= AUTH_RULE.max; attempt++) {
			await expect(
				rateLimitStorage.consume("ip:1.2.3.4:/sign-in/email", AUTH_RULE),
			).resolves.toEqual({ allowed: true, retryAfter: null });
		}

		const refused = await rateLimitStorage.consume(
			"ip:1.2.3.4:/sign-in/email",
			AUTH_RULE,
		);
		expect(refused.allowed).toBe(false);
		expect(refused.retryAfter).toBeGreaterThan(0);
		expect(refused.retryAfter).toBeLessThanOrEqual(AUTH_RULE.window);
		expect(getTestRateLimitBinding("RL_AUTH").calls).toHaveLength(
			AUTH_RULE.max + 1,
		);
	});

	it("counts each key separately", async () => {
		for (let attempt = 1; attempt <= AUTH_RULE.max; attempt++) {
			await rateLimitStorage.consume("ip:1.1.1.1:/sign-in/email", AUTH_RULE);
		}

		await expect(
			rateLimitStorage.consume("ip:2.2.2.2:/sign-in/email", AUTH_RULE),
		).resolves.toEqual({ allowed: true, retryAfter: null });
	});

	it("routes Better Auth's sensitive 10-second rule to its 10s binding", async () => {
		const sensitive = { window: 10, max: 3 };
		for (let attempt = 1; attempt <= 3; attempt++) {
			await expect(
				rateLimitStorage.consume("ip:3.3.3.3:/sign-up/email", sensitive),
			).resolves.toEqual({ allowed: true, retryAfter: null });
		}
		await expect(
			rateLimitStorage.consume("ip:3.3.3.3:/sign-up/email", sensitive),
		).resolves.toEqual({ allowed: false, retryAfter: 10 });
		expect(getTestRateLimitBinding("RL_AUTH_SENSITIVE").calls).toHaveLength(4);
		expect(getTestRateLimitBinding("RL_AUTH").calls).toHaveLength(0);
	});

	it("refuses an unconfigured rule loudly", async () => {
		await expect(
			rateLimitStorage.consume("ip:4.4.4.4:/x", { window: 15, max: 2 }),
		).rejects.toThrow("No Workers Rate Limiting binding configured");
	});

	it("fails open with a warning when the binding throws", async () => {
		const perfLog = await import("../perf-log");
		const warn = vi.spyOn(perfLog, "logWarn").mockImplementation(() => {});
		getTestRateLimitBinding("RL_AUTH").failWith = new Error("binding down");
		try {
			await expect(
				rateLimitStorage.consume("ip:5.5.5.5:/sign-in/email", AUTH_RULE),
			).resolves.toEqual({ allowed: true, retryAfter: null });
			expect(warn).toHaveBeenCalledWith(
				"rate-limit",
				expect.stringContaining("failed"),
				expect.any(Error),
			);
		} finally {
			warn.mockRestore();
		}
	});

	it("is the storage the auth config actually uses", async () => {
		const { auth } = await import("../../lib/auth");

		expect(auth.options.rateLimit?.customStorage).toBe(rateLimitStorage);
		expect(auth.options.rateLimit?.enabled).toBe(true);
		expect(auth.options.advanced?.ipAddress?.ipAddressHeaders).toEqual([
			"cf-connecting-ip",
		]);
	});
});

describe("client identity", () => {
	it("trusts only CF-Connecting-IP, never forwarding headers", () => {
		const spoofed = new Request("https://git.test/", {
			headers: {
				"x-forwarded-for": "1.2.3.4, 10.0.0.1",
				"x-vercel-forwarded-for": "5.6.7.8",
				"x-real-ip": "9.9.9.9",
			},
		});
		expect(identityFor(spoofed, null)).toEqual({ kind: "ip", id: "unknown" });

		const edge = new Request("https://git.test/", {
			headers: {
				"cf-connecting-ip": " 203.0.113.7 ",
				"x-forwarded-for": "1.2.3.4",
			},
		});
		expect(identityFor(edge, null)).toEqual({
			kind: "ip",
			id: "203.0.113.7",
		});
	});
});
