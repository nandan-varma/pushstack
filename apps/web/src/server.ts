import handler, { createServerEntry } from "@tanstack/react-start/server-entry";
import { isIndexablePath } from "#/lib/seo";

/**
 * A gist's clone URL (`/{id}.git/…`, or `/gist/{id}.git/…` as gh asks for on
 * GitHub Enterprise) is one path segment, which no TanStack route can express
 * (a param cannot share a segment with a literal suffix), so it is matched
 * here, before the router. Repository clones keep their `$owner.$name.*`
 * routes.
 */
const GIST_GIT_PATH = /^\/(?:gist\/)?[0-9a-f]{32}\.git(?:\/|$)/;

function isGistGitRequest(url: string): boolean {
	try {
		return GIST_GIT_PATH.test(new URL(url).pathname);
	} catch {
		return false;
	}
}

const baseFetch = (request: Request): Promise<Response> => {
	if (isGistGitRequest(request.url)) {
		return import("#/server/git-http").then(({ serveGistGitRequest }) =>
			serveGistGitRequest(request),
		);
	}
	return Promise.resolve(handler.fetch(request));
};

/**
 * The Worker entry applies these security headers to all responses it returns,
 * including gist git responses that bypass TanStack Start. Only the landing
 * page and crawler files are indexable; everything else is noindex.
 * CSP itself is per-request middleware (src/server/csp.ts).
 */
const SECURITY_HEADERS: Record<string, string> = {
	"X-Content-Type-Options": "nosniff",
	"X-Frame-Options": "DENY",
	"Referrer-Policy": "strict-origin-when-cross-origin",
};

function withSecurityHeaders(request: Request, response: Response): Response {
	const pathname = new URL(request.url).pathname;
	const headers = new Headers(response.headers);
	for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
		headers.set(name, value);
	}
	if (!isIndexablePath(pathname)) {
		headers.set("X-Robots-Tag", "noindex, nofollow, noarchive");
	}
	if (pathname === "/robots.txt") {
		headers.set("Cache-Control", "public, max-age=3600, s-maxage=86400");
	}
	return new Response(response.body, {
		status: response.status,
		statusText: response.statusText,
		headers,
	});
}

const fetch = async (request: Request): Promise<Response> =>
	withSecurityHeaders(request, await baseFetch(request));

const serverEntry = createServerEntry({ fetch });

export default serverEntry;

export { RepoStore } from "./server/repo-store";
