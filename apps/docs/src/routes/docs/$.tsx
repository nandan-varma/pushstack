import { createFileRoute, notFound } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { useFumadocsLoader } from "fumadocs-core/source/client";
import { DocsLayout } from "fumadocs-ui/layouts/docs";
import {
	DocsBody,
	DocsDescription,
	DocsPage,
	DocsTitle,
} from "fumadocs-ui/layouts/docs/page";
import { Suspense, use } from "react";
import { getMDXComponents } from "@/components/mdx";
import { baseOptions } from "@/lib/layout.shared";
import { DOCS_SITE_URL, docsPageTitle } from "@/lib/seo";
import { docs, source } from "@/lib/source";

const serverLoader = createServerFn({ method: "GET" })
	.validator((slugs: string[]) => slugs)
	.handler(async ({ data: slugs }) => {
		const page = source.getPage(slugs);
		if (!page) throw notFound();
		if (!page.data.description)
			throw new Error(`docs page missing description: ${page.url}`);
		return {
			path: page.path,
			title: page.data.title,
			description: page.data.description,
			url: page.url,
			pageTree: await source.serializePageTree(source.getPageTree()),
		};
	});

export const Route = createFileRoute("/docs/$")({
	loader: async ({ params }) => {
		const slugs = params._splat?.split("/").filter(Boolean) ?? [];
		const data = await serverLoader({ data: slugs });
		await docs.getPage(data.path)?.preload();
		return data;
	},
	head: ({ loaderData }) => {
		if (!loaderData) return {};
		const title = docsPageTitle(loaderData.title, loaderData.url);
		const canonical = `${DOCS_SITE_URL}${loaderData.url}`;
		return {
			meta: [
				{ title },
				{ name: "description", content: loaderData.description },
				{ property: "og:type", content: "website" },
				{ property: "og:site_name", content: "PushStack Docs" },
				{ property: "og:title", content: title },
				{ property: "og:description", content: loaderData.description },
				{ property: "og:url", content: canonical },
				{ name: "twitter:card", content: "summary" },
				{ name: "twitter:title", content: title },
				{ name: "twitter:description", content: loaderData.description },
			],
			links: [{ rel: "canonical", href: canonical }],
		};
	},
	component: Page,
});

function Content({ path }: { path: string }) {
	const page = docs.getPage(path);
	if (!page) throw new Error(`unknown page: ${path}`);
	const { toc } = use(page.load());
	const MDX = page.body;
	return (
		<DocsPage toc={toc}>
			<DocsTitle>{page.title}</DocsTitle>
			<DocsDescription>{page.description}</DocsDescription>
			<DocsBody>
				<MDX components={getMDXComponents()} />
			</DocsBody>
		</DocsPage>
	);
}

function Page() {
	const data = useFumadocsLoader(Route.useLoaderData());
	return (
		<DocsLayout {...baseOptions()} tree={data.pageTree}>
			<Suspense>
				<Content path={data.path} />
			</Suspense>
		</DocsLayout>
	);
}
