/**
 * @vitest-environment node
 *
 * Real Better Auth against in-memory D1: turning on TOTP makes the next
 * password sign-in stop at the second factor, and the user hook refuses an
 * invalid username however the user is created (a GitHub sign-up included).
 */
import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
	process.env.BETTER_AUTH_SECRET ??=
		"test-better-auth-secret-with-32-plus-characters";
});

vi.mock("#/db", async () => ({
	db: await (await import("../../test/d1-db")).createTestDb(),
}));

vi.mock("../email", () => ({ sendEmail: vi.fn(async () => undefined) }));

await (await import("../auth")).auth.$context;

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** RFC 6238 TOTP (SHA-1, 30 s, 6 digits), as authenticator apps compute it. */
function totp(secret: string, now = Date.now()): string {
	let bits = "";
	for (const char of secret.replace(/=+$/, "").toUpperCase()) {
		bits += BASE32.indexOf(char).toString(2).padStart(5, "0");
	}
	const key = Buffer.from(
		(bits.match(/.{8}/g) ?? []).map((byte) => Number.parseInt(byte, 2)),
	);
	const counter = Buffer.alloc(8);
	counter.writeBigUInt64BE(BigInt(Math.floor(now / 30_000)));
	const hmac = createHmac("sha1", key).update(counter).digest();
	const offset = (hmac.at(-1) ?? 0) & 0xf;
	const code = (hmac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000;
	return String(code).padStart(6, "0");
}

async function signIn(username: string, password: string) {
	const { auth } = await import("../auth");
	return auth.api.signInUsername({
		body: { username, password },
		returnHeaders: true,
	});
}

describe("two-factor authentication", () => {
	it("asks for a TOTP code at sign-in once it is turned on", async () => {
		const { auth } = await import("../auth");
		const { db } = await import("#/db");
		const { user } = await import("../../db/schema");
		const { eq } = await import("drizzle-orm");
		const password = "correct-horse-battery";
		const created = await auth.api.signUpEmail({
			body: {
				email: "mona@example.com",
				password,
				name: "Mona",
				username: "mona",
			},
		});
		await db
			.update(user)
			.set({ emailVerified: true })
			.where(eq(user.id, created.user.id));

		const first = await signIn("mona", password);
		const cookie = first.headers.get("set-cookie") ?? "";
		const headers = new Headers({ cookie });
		const enabled = await auth.api.enableTwoFactor({
			body: { password },
			headers,
		});
		if (!("totpURI" in enabled)) throw new Error("expected a TOTP URI");
		expect(enabled.backupCodes.length).toBeGreaterThan(0);
		const secret = new URL(enabled.totpURI).searchParams.get("secret") ?? "";
		await auth.api.verifyTOTP({ body: { code: totp(secret) }, headers });
		const [row] = await db
			.select()
			.from(user)
			.where(eq(user.id, created.user.id));
		expect(row?.twoFactorEnabled).toBe(true);

		const second = await signIn("mona", password);
		expect(second.response).toMatchObject({ twoFactorRedirect: true });
	});

	it("refuses a reserved username from any sign-up path", async () => {
		const { auth } = await import("../auth");
		const context = await auth.$context;
		await expect(
			context.internalAdapter.createUser(
				{
					email: "settings@example.com",
					name: "Settings",
					emailVerified: true,
					username: "settings",
				},
				{ method: "oauth", oauth: { providerId: "github" } },
			),
		).rejects.toThrow("Username is invalid");
	});
});
