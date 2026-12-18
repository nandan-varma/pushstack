import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { db } from "#/db";
import * as authSchema from "#/db/schema";
import { addLogin, loginTaken } from "#/server/logins-store";
import { logError } from "#/server/perf-log";
import { rateLimitStorage } from "#/server/rate-limit";
import { createAuth } from "./auth-config";
import { sendEmail } from "./email";

const secret = process.env.BETTER_AUTH_SECRET;
if (!secret)
	throw new Error("BETTER_AUTH_SECRET environment variable is required");

export const auth = createAuth({
	database: drizzleAdapter(db, { schema: authSchema, provider: "sqlite" }),
	secret,
	baseURL: process.env.BETTER_AUTH_URL ?? "https://git.nandan.fyi",
	sendEmail,
	loginTaken,
	addLogin,
	logError,
	rateLimitStorage,
});
