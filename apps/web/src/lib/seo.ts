import { SITE_URL } from "./site";

export const HOME_TITLE = "PushStack — Your GitHub workflow, at a new address";
export const HOME_DESCRIPTION =
	"A GitHub-compatible code forge with repositories, issues, pull requests, and the REST and GraphQL APIs stock gh already uses. Move repos in three commands.";
export const HOME_CANONICAL = `${SITE_URL}/`;
export const OG_IMAGE = `${SITE_URL}/og-image.png`;

export const HOME_STRUCTURED_DATA = {
	"@context": "https://schema.org",
	"@type": "SoftwareApplication",
	name: "PushStack",
	applicationCategory: "DeveloperApplication",
	operatingSystem: "Web",
	url: HOME_CANONICAL,
	description: HOME_DESCRIPTION,
	author: {
		"@type": "Person",
		name: "Nandan Varma",
		url: "https://www.nandan.fyi",
	},
};

/**
 * Search engines may only index the landing page and the crawler files; every
 * other path renders per-request repo content that must stay out of indexes.
 */
const INDEXABLE_PATHS = new Set(["/", "/robots.txt", "/sitemap.xml"]);

export function isIndexablePath(pathname: string): boolean {
	return INDEXABLE_PATHS.has(pathname);
}
