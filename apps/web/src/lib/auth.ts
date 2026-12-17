import { APIError, betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { username } from "better-auth/plugins";
import { tanstackStartCookies } from "better-auth/tanstack-start";
import { db } from "#/db/index";
import * as authSchema from "#/db/schema";
import { addLogin, loginTaken } from "#/server/logins-store";
import { logError } from "#/server/perf-log";
import { rateLimitStorage } from "#/server/rate-limit";
import {
	AUTH_RATE_LIMIT_MAX,
	AUTH_RATE_LIMIT_WINDOW_SECONDS,
} from "#/server/rate-limit-config";
import { sendEmail } from "./email";
import { isReservedName } from "./reserved-names";
import { MAX_USERNAME_LENGTH, STORAGE_NAME_RE } from "./storage-name";

const authSecret = process.env.BETTER_AUTH_SECRET;

if (!authSecret) {
	throw new Error("BETTER_AUTH_SECRET environment variable is required");
}

// Better Auth uses baseURL when issuing cookies and checking trusted origins.
const APP_URL = process.env.BETTER_AUTH_URL ?? "https://git.nandan.fyi";

function escapeHtml(text: string): string {
	return text
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");
}

// A user's repositories live under `repos/{username}/` in storage
// (git-storage-naming.ts), so the username is required and can't change:
// changing it would orphan every repository the user owns, and let whoever
// later took the old name inherit that storage. The username plugin exposes
// username changes through update-user, so they're refused here, server-side.
//
// `email` is listed for the same reason every other invariant here is: the
// refusal has to be a line in this app, not a property of whichever Better
// Auth flow happens to be enabled. Today /update-user rejects an email field
// itself and /change-email is off (`user.changeEmail.enabled` is unset), but
// turning that flow on would otherwise silently make the address mutable.
const IMMUTABLE_USER_FIELDS = ["username", "displayUsername", "email"];

export const auth = betterAuth({
	database: drizzleAdapter(db, {
		schema: authSchema,
		provider: "pg",
	}),
	emailAndPassword: {
		enabled: true,
		requireEmailVerification: true,
		minPasswordLength: 8,
		sendResetPassword: async ({ user, url }) => {
			await sendEmail({
				to: user.email,
				subject: "Reset your PushStack password",
				html: `<p>Hi ${escapeHtml(user.name || user.email)},</p><p>Click <a href="${escapeHtml(url)}">here</a> to reset your password. This link expires in 1 hour.</p><p>If you didn't request this, you can ignore this email.</p>`,
			});
		},
	},
	emailVerification: {
		sendOnSignUp: true,
		sendVerificationEmail: async ({ user, url }) => {
			await sendEmail({
				to: user.email,
				subject: "Verify your PushStack email",
				html: `<p>Hi ${escapeHtml(user.name || user.email)},</p><p>Click <a href="${escapeHtml(url)}">here</a> to verify your email address.</p>`,
			});
		},
	},
	databaseHooks: {
		user: {
			create: {
				before: async (data) => {
					if (typeof data.username !== "string" || !data.username) {
						throw new APIError("BAD_REQUEST", {
							message: "A username is required",
						});
					}
					// GitHub's 422 for a name that is already taken, including a
					// case variant of a user's or an organization's login.
					if (await loginTaken(data.username)) {
						throw new APIError("UNPROCESSABLE_ENTITY", {
							message: "Username is already taken",
						});
					}
				},
				after: async (createdUser) => {
					const login = createdUser.username;
					if (typeof login !== "string") return;
					try {
						await addLogin({
							login,
							kind: "user",
							refId: createdUser.id,
						});
					} catch (error) {
						// The user row is committed; the registry write is retried by
						// the next db:push backfill rather than failing the signup.
						logError("auth", `recording login ${login}`, error);
					}
				},
			},
			update: {
				before: async (data) => {
					const changed = IMMUTABLE_USER_FIELDS.filter(
						(field) => field in data && data[field] !== undefined,
					);
					if (changed.length > 0) {
						throw new APIError("BAD_REQUEST", {
							message: `${changed.join(", ")} can't be changed`,
						});
					}
				},
			},
		},
	},
	secret: authSecret,
	baseURL: APP_URL,
	trustedOrigins: [APP_URL],
	session: {
		expiresIn: 60 * 60 * 24 * 7,
		updateAge: 60 * 60 * 24,
		cookieCache: {
			enabled: true,
			maxAge: 5 * 60,
		},
	},
	rateLimit: {
		enabled: true,
		window: AUTH_RATE_LIMIT_WINDOW_SECONDS,
		max: AUTH_RATE_LIMIT_MAX,
		// Counters in Workers Rate Limiting bindings rather than Better Auth's
		// per-instance Map. See server/rate-limit.ts.
		customStorage: rateLimitStorage,
	},
	advanced: {
		ipAddress: {
			ipAddressHeaders: ["cf-connecting-ip"],
		},
		cookiePrefix: "pushstack",
		useSecureCookies: true,
		crossSubDomainCookies: {
			enabled: false,
		},
	},
	plugins: [
		tanstackStartCookies(),
		username({
			minUsernameLength: 3,
			maxUsernameLength: MAX_USERNAME_LENGTH,
			// One storage-path segment: letters, digits, ".", "_", "-", starting
			// and ending alphanumeric — same rule as repository names. Users live
			// at `/{username}`, so top-level route names are reserved.
			usernameValidator: (name) =>
				STORAGE_NAME_RE.test(name) && !isReservedName(name),
		}),
	],
});
