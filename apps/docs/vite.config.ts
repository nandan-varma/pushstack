import { readdirSync } from "node:fs";
import path from "node:path";
import { cloudflare } from "@cloudflare/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import viteReact from "@vitejs/plugin-react";
import { fumadocsMdx } from "fumadocs-mdx/vite";
import { defineConfig, type Plugin } from "vite";
import { docsPageUrl } from "./src/lib/seo";

const CONTENT_DIR = path.resolve(import.meta.dirname, "content/docs");

function sitemapPlugin(): Plugin {
	return {
		name: "docs-sitemap",
		apply: "build",
		generateBundle() {
			if (this.environment.name !== "client") return;
			const entries = readdirSync(CONTENT_DIR, {
				recursive: true,
				encoding: "utf8",
			});
			const urls = entries
				.map((entry) => entry.replaceAll(path.sep, "/"))
				.filter((entry) => /\.mdx?$/.test(entry))
				.map((entry) => {
					const slug = entry.replace(/\.mdx?$/, "").replace(/(^|\/)index$/, "");
					return docsPageUrl(slug ? slug.split("/") : []);
				})
				.sort();
			const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls
	.map(
		(url) => `	<url>
		<loc>${url}</loc>
	</url>`,
	)
	.join("\n")}
</urlset>
`;
			this.emitFile({ type: "asset", fileName: "sitemap.xml", source: xml });
		},
	};
}

export default defineConfig({
	resolve: { tsconfigPaths: true },
	plugins: [
		cloudflare({ viteEnvironment: { name: "ssr" } }),
		fumadocsMdx({ macro: { include: ["src/**/*.ts", "src/**/*.tsx"] } }),
		tailwindcss(),
		tanstackStart({
			pages: [{ path: "/docs" }],
			prerender: {
				enabled: true,
				autoSubfolderIndex: false,
				crawlLinks: true,
				failOnError: true,
				filter: ({ path }) => path !== "/" && !path.includes("#"),
			},
		}),
		viteReact(),
		sitemapPlugin(),
	],
});
