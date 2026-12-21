/**
 * The Content-Security-Policy header, built per request.
 *
 * `script-src` is nonce-based instead of `'unsafe-inline'`. Without a nonce an
 * injected inline script or event handler still executes, which makes the
 * policy decorative against the attack it exists for; with one, only the tags
 * the server stamped can run. The nonce is generated per request, handed to the
 * router through the middleware context (so every script React and TanStack
 * Router render carries it — see `src/router.tsx`), and written into the header
 * here, both from this same middleware call.
 *
 * Our own inline theme script is rendered with `ScriptOnce` (src/routes/__root.tsx):
 * server-only and stamped with the same nonce, so it needs no exception here.
 *
 * `style-src` deliberately keeps `'unsafe-inline'` and carries no nonce:
 * Shiki's highlighted output puts theme colours in inline `style` *attributes*,
 * which no nonce can cover, and in browsers that implement "a nonce makes
 * 'unsafe-inline' ineffective" adding one here would break highlighting. Inline
 * styles cannot execute script, so the concession stays confined to CSS.
 *
 * In a development build the header is sent report-only: Vite's client and the
 * TanStack devtools inject inline scripts that carry no nonce, and enforcing a
 * nonce policy there would break the dev server rather than secure it. Sending
 * the same policy report-only keeps the two in step and surfaces violations
 * during development instead of at deploy time.
 */
import { createMiddleware } from "@tanstack/react-start";
import { setResponseHeader } from "@tanstack/react-start/server";

const NONCE_BYTES = 16;

export function generateNonce(): string {
	const bytes = crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary);
}

/**
 * The policy. `nonce` is `null` only in a development build, where scripts are
 * additionally allowed inline so the dev server's own injected scripts run.
 */
export function contentSecurityPolicy(nonce: string | null): string {
	const scriptSources = ["'self'"];
	if (nonce) scriptSources.push(`'nonce-${nonce}'`);
	else scriptSources.push("'unsafe-inline'");

	return [
		"default-src 'self'",
		`script-src ${scriptSources.join(" ")}`,
		"style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
		// READMEs link images from anywhere; that is a content decision, not a
		// script-execution one.
		"img-src 'self' data: blob: https:",
		"font-src 'self' https://fonts.gstatic.com",
		"connect-src 'self'",
		"frame-ancestors 'none'",
		"base-uri 'self'",
		"object-src 'none'",
		// Has no fallback to default-src, so without it a submitted form can post
		// anywhere.
		"form-action 'self'",
	].join("; ");
}

/**
 * The global request middleware. It generates the nonce, hands it to the rest of
 * the request through the middleware context (where `src/router.tsx` reads it
 * with `getGlobalStartContext()`), and sets the header — both from this one
 * call, so the document and the header cannot disagree about the nonce.
 */
export const cspMiddleware = createMiddleware({ type: "request" }).server(
	async ({ next }) => {
		const nonce = generateNonce();
		setResponseHeader(
			import.meta.env.PROD
				? "Content-Security-Policy"
				: "Content-Security-Policy-Report-Only",
			contentSecurityPolicy(nonce),
		);
		return next({ context: { nonce } });
	},
);
