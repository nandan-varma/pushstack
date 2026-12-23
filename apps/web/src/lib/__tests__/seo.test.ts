import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	HOME_CANONICAL,
	HOME_DESCRIPTION,
	HOME_STRUCTURED_DATA,
	HOME_TITLE,
	isIndexablePath,
} from "../seo";

const publicDir = join(import.meta.dirname, "../../../public");
const read = (name: string) => readFileSync(join(publicDir, name), "utf8");

describe("search indexing policy", () => {
	it("allows only the landing page and crawler files", () => {
		expect(isIndexablePath("/")).toBe(true);
		expect(isIndexablePath("/robots.txt")).toBe(true);
		expect(isIndexablePath("/sitemap.xml")).toBe(true);
		expect(isIndexablePath("/nandan-varma/pushstack")).toBe(false);
		expect(isIndexablePath("/assets/app.js")).toBe(false);
		expect(isIndexablePath("/about")).toBe(false);
	});

	it("keeps the landing page metadata within search-result limits", () => {
		expect(HOME_TITLE.length).toBeLessThanOrEqual(60);
		expect(HOME_DESCRIPTION.length).toBeLessThanOrEqual(155);
		expect(HOME_CANONICAL).toBe("https://git.nandan.fyi/");
		expect(HOME_STRUCTURED_DATA).toMatchObject({
			"@type": "SoftwareApplication",
			applicationCategory: "DeveloperApplication",
			operatingSystem: "Web",
			author: {
				"@type": "Person",
				name: "Nandan Varma",
				url: "https://www.nandan.fyi",
			},
		});
	});

	it("publishes robots.txt and a sitemap with only the landing page", () => {
		expect(read("robots.txt").trim().split("\n")).toEqual([
			"User-agent: *",
			"Allow: /$",
			"Allow: /assets/",
			"Disallow: /",
			"",
			"Sitemap: https://git.nandan.fyi/sitemap.xml",
		]);
		const locs = [...read("sitemap.xml").matchAll(/<loc>([^<]+)<\/loc>/g)].map(
			(match) => match[1],
		);
		expect(locs).toEqual(["https://git.nandan.fyi/"]);
	});

	it("excludes crawler files from the static noindex header", () => {
		const headers = read("_headers");
		expect(headers).toMatch(
			/\/\*\n(?: {2}.*\n)* {2}X-Robots-Tag: noindex, nofollow, noarchive/,
		);
		expect(headers).toContain("/robots.txt\n");
		expect(headers).toContain("  ! X-Robots-Tag");
		expect(headers).toContain("/sitemap.xml\n");
	});
});
