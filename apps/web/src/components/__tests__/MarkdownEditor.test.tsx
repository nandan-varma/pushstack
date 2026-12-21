import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, test, vi } from "vitest";

vi.mock("@/components/MarkdownRenderer", () => ({
	default: ({ content }: { content: string }) => (
		<div data-testid="rendered">{content}</div>
	),
}));

import { MarkdownEditor } from "../MarkdownEditor";

test("previews what was written and still submits it with the form", async () => {
	const user = userEvent.setup();
	const submitted: string[] = [];
	render(
		<form
			onSubmit={(event) => {
				event.preventDefault();
				submitted.push(String(new FormData(event.currentTarget).get("body")));
			}}
		>
			<MarkdownEditor name="body" aria-label="Body" defaultValue="" />
			<button type="submit">Send</button>
		</form>,
	);

	await user.type(screen.getByRole("textbox", { name: "Body" }), "**hi**");
	await user.click(screen.getByRole("tab", { name: "Preview" }));
	expect(await screen.findByTestId("rendered")).toHaveTextContent("**hi**");

	await user.click(screen.getByRole("button", { name: "Send" }));
	expect(submitted).toEqual(["**hi**"]);
});

test("an empty preview says so", async () => {
	const user = userEvent.setup();
	render(<MarkdownEditor aria-label="Body" value="" onChange={() => {}} />);
	await user.click(screen.getByRole("tab", { name: "Preview" }));
	expect(screen.getByText("Nothing to preview")).toBeVisible();
});
