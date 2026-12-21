import { useEffect, useRef } from "react";
import { useHighlightedCode } from "@/hooks/use-highlighted-code";
import { countLines } from "@/lib/language-detection";

interface CodeViewerProps {
	code: string;
	language: string;
}

/** Matches `.code-viewer-html pre.shiki`: 13px type on a 1.6 line height. */
const LINE_HEIGHT_REM = 0.8125 * 1.6;
const VERTICAL_PADDING_REM = 0.875 + 1;

/**
 * Highlighted source with line numbers, flush inside its panel. Until the
 * highlighter answers, the exact height the code will take is reserved, so
 * nothing below it moves when it appears.
 */
export default function CodeViewer({ code, language }: CodeViewerProps) {
	// A final newline ends the last line rather than starting another, as git
	// counts lines; highlighting it would show an empty numbered line.
	const source = code.endsWith("\n") ? code.slice(0, -1) : code;
	const highlight = useHighlightedCode(source, language);
	const lineCount = countLines(code);
	const container = useRef<HTMLDivElement>(null);
	const html = highlight.status === "done" ? highlight.html : null;

	// GitHub's `#L12` / `#L12-L20` line links: mark and scroll to the lines.
	useEffect(() => {
		if (html === null) return;
		const select = () => {
			const lines = container.current?.querySelectorAll<HTMLElement>(".line");
			if (!lines) return;
			for (const line of lines) line.removeAttribute("data-selected");
			const match = /^#L(\d+)(?:-L(\d+))?$/.exec(window.location.hash);
			if (!match) return;
			const start = Number(match[1]);
			const end = Math.max(start, Number(match[2] ?? start));
			for (let n = start; n <= Math.min(end, lines.length); n++) {
				lines[n - 1]?.setAttribute("data-selected", "");
			}
			lines[start - 1]?.scrollIntoView({ block: "center" });
		};
		select();
		window.addEventListener("hashchange", select);
		return () => window.removeEventListener("hashchange", select);
	}, [html]);

	if (highlight.status === "pending") {
		return (
			<div
				role="status"
				aria-busy="true"
				aria-label="Highlighting code"
				style={{
					height: `${lineCount * LINE_HEIGHT_REM + VERTICAL_PADDING_REM}rem`,
				}}
			/>
		);
	}

	if (highlight.status === "failed") {
		// Only when the highlighter itself fails: the code must stay readable.
		return (
			<pre className="m-0 overflow-x-auto px-5 py-3.5 font-mono text-[13px] leading-[1.6] whitespace-pre text-bjork-text-medium">
				<code>{source}</code>
			</pre>
		);
	}

	return (
		<div className="overflow-x-auto">
			<div
				ref={container}
				className="code-viewer-html with-line-numbers"
				// biome-ignore lint/security/noDangerouslySetInnerHtml: Shiki output is self-escaping HTML
				dangerouslySetInnerHTML={{ __html: highlight.html }}
			/>
		</div>
	);
}
