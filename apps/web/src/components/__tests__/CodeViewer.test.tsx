import { render, waitFor } from "@testing-library/react";
import { expect, test, vi } from "vitest";

vi.mock("@/lib/syntax-highlight-client", () => ({
	requestHighlight: vi.fn(
		async (code: string) =>
			`<pre class="shiki"><code>${code
				.split("\n")
				.map((line) => `<span class="line">${line}</span>`)
				.join("\n")}</code></pre>`,
	),
}));

import CodeViewer from "../CodeViewer";

test("a final newline ends the last line instead of numbering an empty one", async () => {
	const { container } = render(
		<CodeViewer code={"const a = 1;\nconst b = 2;\n"} language="ts" />,
	);
	await waitFor(() => expect(container.querySelector(".line")).not.toBeNull());
	expect(container.querySelectorAll(".line")).toHaveLength(2);
});
