/**
 * @vitest-environment node
 *
 * The Content-Security-Policy is a security control only if it is actually
 * enforcing: `script-src 'unsafe-inline'` — what this app shipped before —
 * lets an injected inline script or event handler run, so the policy has to
 * carry a per-request nonce and the nonce has to reach the header. These tests
 * hold the policy to that.
 */
import { describe, expect, it } from "vitest";
import { contentSecurityPolicy, generateNonce } from "../csp";

function directives(policy: string): Map<string, string> {
	return new Map(
		policy.split("; ").map((part) => {
			const [name, ...values] = part.split(" ");
			return [name as string, values.join(" ")];
		}),
	);
}

describe("contentSecurityPolicy", () => {
	it("allows scripts only by nonce and same-origin", () => {
		const nonce = "test-nonce-value";
		const scriptSrc = directives(contentSecurityPolicy(nonce)).get(
			"script-src",
		);

		expect(scriptSrc).toContain("'self'");
		expect(scriptSrc).toContain(`'nonce-${nonce}'`);
		expect(scriptSrc).not.toContain("'sha256-");
		expect(scriptSrc).not.toContain("'unsafe-inline'");
	});

	it("falls back to 'unsafe-inline' only when there is no nonce (development)", async () => {
		const scriptSrc = directives(contentSecurityPolicy(null)).get("script-src");

		expect(scriptSrc).toContain("'unsafe-inline'");
		expect(scriptSrc).not.toContain("'nonce-");
	});

	it("keeps 'unsafe-inline' for styles, where a nonce would disable it", async () => {
		const styleSrc = directives(contentSecurityPolicy("test-nonce-value")).get(
			"style-src",
		);

		// Shiki's highlighted output styles inline attributes, which a nonce
		// cannot cover; adding one here would make browsers ignore
		// 'unsafe-inline' and blank out every highlighted code block.
		expect(styleSrc).toContain("'unsafe-inline'");
		expect(styleSrc).not.toContain("'nonce-");
	});

	it("blocks framing, plugins, and cross-origin form posts", async () => {
		const policy = directives(contentSecurityPolicy("n"));

		expect(policy.get("frame-ancestors")).toBe("'none'");
		expect(policy.get("object-src")).toBe("'none'");
		expect(policy.get("base-uri")).toBe("'self'");
		expect(policy.get("form-action")).toBe("'self'");
		expect(policy.get("default-src")).toBe("'self'");
	});

	it("only allows same-origin connections", async () => {
		for (const nonce of ["n", null]) {
			expect(directives(contentSecurityPolicy(nonce)).get("connect-src")).toBe(
				"'self'",
			);
		}
	});
});

describe("generateNonce", () => {
	it("produces a distinct, suitably long base64 value each time", () => {
		const nonces = new Set(Array.from({ length: 64 }, () => generateNonce()));
		expect(nonces.size).toBe(64);
		for (const nonce of nonces) {
			expect(nonce).toMatch(/^[A-Za-z0-9+/]+={0,2}$/);
			expect(atob(nonce)).toHaveLength(16);
		}
	});
});
