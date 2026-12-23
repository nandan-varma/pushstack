export const DOCS_SITE_URL = "https://docs.git.nandan.fyi";
export const DOCS_SITE_NAME = "PushStack Docs";

export function docsPageUrl(slugs: readonly string[]): string {
	return `${DOCS_SITE_URL}/docs${slugs.length > 0 ? `/${slugs.join("/")}` : ""}`;
}

/** Library pages repeat titles like "Getting started", so qualify them. */
export function docsPageTitle(title: string, path: string): string {
	const [, library] = path.split("/").slice(2, 4);
	const section = path.startsWith("/docs/libraries/") ? library : undefined;
	const qualified =
		section && section !== title ? `${title} — ${section}` : title;
	return `${qualified} | ${DOCS_SITE_NAME}`;
}
