import { createAuth } from "../src/lib/auth-config";

function unavailable(): never {
	throw new Error(
		"Runtime services are unavailable during auth schema generation",
	);
}

export const auth = createAuth({
	secret: "pushstack-schema-generation-only",
	baseURL: "http://localhost:3000",
	sendEmail: unavailable,
	loginTaken: unavailable,
	addLogin: unavailable,
	logError: unavailable,
	rateLimitStorage: { consume: unavailable },
});
