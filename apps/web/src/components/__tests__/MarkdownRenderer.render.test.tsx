import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

vi.mock("@tanstack/react-router", () => ({
	Link: ({
		to,
		params,
		children,
		...props
	}: {
		to: string;
		params: Record<string, string>;
		children: ReactNode;
		[key: string]: unknown;
	}) => {
		// TanStack's splat param has no literal `$_splat` placeholder in the
		// route string — it's the bare trailing `$` — so that one substitutes
		// positionally instead of by name, matching the real router's shape.
		let href = to;
		for (const [key, val] of Object.entries(params)) {
			href =
				key === "_splat"
					? href.replace(/\$$/, val)
					: href.replace(`$${key}`, val);
		}
		// Unset optional segments (`{-$tab}`) drop out, as in the real router.
		href = href.replace(/\/\{-\$\w+\}/g, "");
		return (
			<a href={href} data-testid="router-link" {...props}>
				{children}
			</a>
		);
	},
}));

vi.mock("@/lib/syntax-highlight-client", () => ({
	requestHighlightTokens: vi.fn(async (code: string) =>
		code
			.split("\n")
			.map((line) => [
				{ content: line, offset: 0, htmlStyle: { "--shiki-light": "#cf222e" } },
			]),
	),
}));

import { queryKeys } from "@/lib/query-options";
import { requestHighlightTokens } from "@/lib/syntax-highlight-client";
import MarkdownRenderer from "../MarkdownRenderer";

function renderMarkdown(
	props: Omit<Parameters<typeof MarkdownRenderer>[0], never>,
) {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	return render(
		<QueryClientProvider client={queryClient}>
			<MarkdownRenderer {...props} />
		</QueryClientProvider>,
	);
}

describe("MarkdownRenderer link safety", () => {
	it("renders a safe external link as a real anchor with noopener", () => {
		// External-link target/rel handling only applies once buildComponents
		// installs its custom `a` renderer, which requires owner+name.
		renderMarkdown({
			content: "[go](https://example.com)",
			owner: "acme",
			name: "widgets",
		});
		const link = screen.getByRole("link", { name: "go" });
		expect(link).toHaveAttribute("href", "https://example.com");
		expect(link).toHaveAttribute("target", "_blank");
		expect(link).toHaveAttribute("rel", "noopener noreferrer");
	});

	it("does not render a javascript: link as a clickable anchor", () => {
		renderMarkdown({
			content: "[click me](javascript:alert(1))",
			owner: "acme",
			name: "widgets",
		});
		expect(screen.queryByRole("link", { name: "click me" })).toBeNull();
		expect(screen.getByText("click me")).toBeInTheDocument();
	});

	it("does not render a data:text/html link as a clickable anchor", () => {
		renderMarkdown({
			content: "[click me](data:text/html,<script>alert(1)</script>)",
			owner: "acme",
			name: "widgets",
		});
		expect(screen.queryByRole("link", { name: "click me" })).toBeNull();
	});

	it("renders a relative link as plain text when no owner/name context is given", () => {
		// Without owner+name, buildComponents falls back to the minimal-safe
		// anchor (safeAnchor) instead of the Link-aware one — still goes
		// through isSafeHref, just renders a plain relative <a> rather than a
		// router Link.
		renderMarkdown({ content: "[docs](./docs/readme.md)" });
		const link = screen.getByRole("link", { name: "docs" });
		expect(link).toHaveAttribute("href", "./docs/readme.md");
	});

	it("still blocks a javascript: link via the fallback safeAnchor when no owner/name is given", () => {
		renderMarkdown({ content: "[click me](javascript:alert(1))" });
		expect(screen.queryByRole("link", { name: "click me" })).toBeNull();
		expect(screen.getByText("click me")).toBeInTheDocument();
	});

	it("renders a relative repo file link as a router Link when branch context is given", () => {
		renderMarkdown({
			content: "[docs](./docs/readme.md)",
			owner: "acme",
			name: "widgets",
			branch: "main",
		});
		const link = screen.getByTestId("router-link");
		expect(link).toHaveAttribute(
			"href",
			"/acme/widgets/blob/main/docs/readme.md",
		);
	});

	it("rewrites a cross-entity reference link (#N style) to the router Link for that resource", () => {
		renderMarkdown({
			content: "[see PR](/acme/widgets/pull/42)",
			owner: "acme",
			name: "widgets",
		});
		const link = screen.getByTestId("router-link");
		expect(link).toHaveAttribute("href", "/acme/widgets/pull/42");
	});

	it("does not render a relative link as an unsafe raw anchor even without branch context", () => {
		renderMarkdown({
			content: "[click me](javascript:alert(1))",
			owner: "acme",
			name: "widgets",
		});
		expect(screen.queryByRole("link", { name: "click me" })).toBeNull();
	});
});

describe("MarkdownRenderer image safety", () => {
	// The isSafeImageSrc guard lives in buildComponents' custom `img` renderer,
	// which (like `a`) is only installed once owner+name are given; without
	// them the fallback safeImg applies the same guard. Owner+name is passed
	// here so the branch-aware, file-relative src rewriting is exercised too.
	it("renders a safe inline base64 image", () => {
		renderMarkdown({
			content: "![alt](data:image/png;base64,AAAA)",
			owner: "acme",
			name: "widgets",
		});
		const img = screen.getByAltText("alt");
		expect(img).toHaveAttribute("src", "data:image/png;base64,AAAA");
	});

	it("does not render an image with a data:text/html src", () => {
		renderMarkdown({
			content: "![alt](data:text/html,<script>alert(1)</script>)",
			owner: "acme",
			name: "widgets",
		});
		expect(screen.queryByAltText("alt")).toBeNull();
	});

	it("does not render an image with a javascript: src", () => {
		renderMarkdown({
			content: "![alt](javascript:alert(1))",
			owner: "acme",
			name: "widgets",
		});
		expect(screen.queryByAltText("alt")).toBeNull();
	});

	it("still allows a safe base64 image via the fallback safeImg when no owner/name is given", () => {
		renderMarkdown({ content: "![alt](data:image/png;base64,AAAA)" });
		const img = screen.getByAltText("alt");
		expect(img).toHaveAttribute("src", "data:image/png;base64,AAAA");
	});

	it("rewrites a relative image src to the raw-content route when branch context is given", () => {
		renderMarkdown({
			content: "![diagram](./assets/diagram.png)",
			owner: "acme",
			name: "widgets",
			branch: "main",
			filePath: "README.md",
		});
		const img = screen.getByAltText("diagram");
		expect(img).toHaveAttribute(
			"src",
			"/acme/widgets/raw/main/assets/diagram.png",
		);
	});

	it("resolves a relative image src against the file that contains it", () => {
		renderMarkdown({
			content: "![diagram](./diagram.png)",
			owner: "acme",
			name: "widgets",
			branch: "main",
			filePath: "docs/guides/README.md",
		});
		expect(screen.getByAltText("diagram")).toHaveAttribute(
			"src",
			"/acme/widgets/raw/main/docs/guides/diagram.png",
		);
	});

	it("does not invent a src for a relative image that escapes the repository root", () => {
		renderMarkdown({
			content: "![diagram](../../../../etc/passwd)",
			owner: "acme",
			name: "widgets",
			branch: "main",
			filePath: "docs/README.md",
		});
		expect(screen.queryByAltText("diagram")).toBeNull();
	});

	it("resolves a relative link target against the containing file too", () => {
		renderMarkdown({
			content: "[sibling](../other/y.md)",
			owner: "acme",
			name: "widgets",
			branch: "main",
			filePath: "docs/guides/x.md",
		});
		expect(screen.getByTestId("router-link")).toHaveAttribute(
			"href",
			"/acme/widgets/blob/main/docs/other/y.md",
		);
	});

	it("never emits an href or src the browser resolves to javascript:", () => {
		// `java\tscript:` and `\u0001javascript:` are both live javascript: URLs
		// to a browser: the URL parser strips the tab / leading control before
		// it looks for a scheme. The markdown parser percent-encodes the control
		// character, which is what keeps these inert today — so assert the
		// outcome through the browser's own URL algorithm rather than trusting
		// that encoding to keep happening.
		for (const payload of [
			"[click me](<java\tscript:alert(1)>)",
			"[click me](<\u0001javascript:alert(1)>)",
			"[click me](<java\u0000script:alert(1)>)",
			"![alt](<java\tscript:alert(1)>)",
		]) {
			const { container, unmount } = renderMarkdown({
				content: payload,
				owner: "acme",
				name: "widgets",
			});
			for (const element of container.querySelectorAll("a[href], img[src]")) {
				const value =
					element.getAttribute("href") ?? element.getAttribute("src") ?? "";
				expect(new URL(value, "https://example.test/").protocol).not.toBe(
					"javascript:",
				);
				expect(
					[...value].some(
						(character) =>
							character.charCodeAt(0) <= 0x20 ||
							character.charCodeAt(0) === 0x7f,
					),
				).toBe(false);
			}
			unmount();
		}
	});
});

describe("MarkdownRenderer basic rendering", () => {
	it("renders plain markdown content", () => {
		renderMarkdown({ content: "# Hello\n\nWorld" });
		expect(screen.getByText("Hello")).toBeInTheDocument();
		expect(screen.getByText("World")).toBeInTheDocument();
	});

	it("applies the given className to the wrapper", () => {
		const { container } = renderMarkdown({
			content: "hi",
			className: "custom-md",
		});
		expect(container.querySelector(".custom-md")).toBeInTheDocument();
	});
});

describe("MarkdownRenderer references", () => {
	it("links a mention, #N and a SHA, but nothing inside a code span", () => {
		const queryClient = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		queryClient.setQueryData(queryKeys.repoThreadReferences(1, [7]), [
			{ number: 7, kind: "issue" },
		]);
		render(
			<QueryClientProvider client={queryClient}>
				<MarkdownRenderer
					content={"thanks @octocat, fixes #7 in abc1234 `@bob #7 abc1234`"}
					owner="acme"
					name="widgets"
					repoId={1}
				/>
			</QueryClientProvider>,
		);
		const hrefs = screen
			.getAllByRole("link")
			.map((a) => a.getAttribute("href"));
		expect(hrefs).toEqual([
			"/octocat",
			"/acme/widgets/issues/7",
			"/acme/widgets/commit/abc1234",
		]);
		expect(screen.getByText("@bob #7 abc1234").tagName).toBe("CODE");
	});
});

describe("fenced code", () => {
	it("colors a block with a language and leaves one without as text", async () => {
		const { container } = render(
			<QueryClientProvider client={new QueryClient()}>
				<MarkdownRenderer
					content={"```ts\nconst a = 1;\n```\n\n```\nplain\n```"}
				/>
			</QueryClientProvider>,
		);
		await waitFor(() =>
			expect(container.querySelector("pre code span[style]")).not.toBeNull(),
		);
		const colored = container.querySelector("pre code span[style]");
		expect(colored?.textContent).toBe("const a = 1;");
		expect(colored?.getAttribute("style")).toContain("--shiki-light");
		expect(requestHighlightTokens).toHaveBeenCalledTimes(1);
		const blocks = container.querySelectorAll("pre code");
		expect(blocks[0]?.textContent).toBe("const a = 1;\n");
		expect(blocks[1]?.textContent).toBe("plain\n");
	});
});
