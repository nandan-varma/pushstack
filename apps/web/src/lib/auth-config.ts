import { passkey } from "@better-auth/passkey";
import { APIError, type BetterAuthOptions, betterAuth } from "better-auth";
import { twoFactor, username } from "better-auth/plugins";
import { tanstackStartCookies } from "better-auth/tanstack-start";
import {
	AUTH_RATE_LIMIT_MAX,
	AUTH_RATE_LIMIT_WINDOW_SECONDS,
} from "../server/rate-limit-config";
import { isReservedName } from "./reserved-names";
import { MAX_USERNAME_LENGTH, STORAGE_NAME_RE } from "./storage-name";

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

export function createAuth({
	database,
	sendEmail,
	loginTaken,
	addLogin,
	logError,
	rateLimitStorage,
	secret,
	baseURL,
	github,
}: {
	database?: BetterAuthOptions["database"];
	sendEmail: typeof import("./email").sendEmail;
	loginTaken: typeof import("#/server/logins-store").loginTaken;
	addLogin: typeof import("#/server/logins-store").addLogin;
	logError: typeof import("#/server/perf-log").logError;
	rateLimitStorage: typeof import("#/server/rate-limit").rateLimitStorage;
	secret: string;
	baseURL: string;
	/** GitHub OAuth app credentials; null where sign-in with GitHub is not configured. */
	github: { clientId: string; clientSecret: string } | null;
}) {
	return betterAuth({
		database,
		user: {
			additionalFields: {
				username: {
					type: "string",
					required: true,
					unique: true,
					sortable: true,
				},
				apiId: {
					type: "number",
					required: true,
					unique: true,
					defaultValue: 0,
					input: false,
					returned: false,
				},
				nextProjectNumber: {
					type: "number",
					required: true,
					defaultValue: 1,
					input: false,
					returned: false,
				},
			},
		},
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
		socialProviders: github
			? {
					github: {
						clientId: github.clientId,
						clientSecret: github.clientSecret,
						// Migrators keep their GitHub login, normalized the way the
						// username plugin stores it.
						mapProfileToUser: (profile) => ({
							username: profile.login.toLowerCase(),
							displayUsername: profile.login,
						}),
					},
				}
			: undefined,
		account: {
			accountLinking: { enabled: true, trustedProviders: ["github"] },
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
						// The username plugin validates only its own sign-up endpoint;
						// a GitHub sign-up arrives here with the mapped login.
						if (
							!STORAGE_NAME_RE.test(data.username) ||
							isReservedName(data.username)
						) {
							throw new APIError("BAD_REQUEST", {
								message: "Username is invalid",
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
							// The user row is already committed; reporting failure would
							// tell the caller to retry a signup that already succeeded.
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
		secret,
		baseURL,
		trustedOrigins: [baseURL],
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
			// GitHub-only accounts have no password; one is still required where set.
			twoFactor({ issuer: "PushStack", allowPasswordless: true }),
			passkey({ rpName: "PushStack" }),
			username({
				minUsernameLength: 3,
				maxUsernameLength: MAX_USERNAME_LENGTH,
				// One storage-path segment: letters, digits, ".", "_", "-", starting
				// and ending alphanumeric — same rule as repository names. Users live
				// at `/{username}`, so top-level route names are reserved.
				usernameValidator: (name) =>
					STORAGE_NAME_RE.test(name) && !isReservedName(name),
			}),
			// Last: it copies the cookies earlier plugins' `hooks.after` set onto
			// the TanStack Start response.
			tanstackStartCookies(),
		],
	});
}
