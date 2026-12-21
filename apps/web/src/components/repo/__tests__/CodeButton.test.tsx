import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, test, vi } from "vitest";
import { CodeButton } from "../CodeButton";

test("the Code menu copies the clone URL and downloads the ref as a ZIP", async () => {
	const user = userEvent.setup();
	const writeClipboard = vi.spyOn(navigator.clipboard, "writeText");
	render(<CodeButton owner="owner" name="project" gitRef="feature/docs" />);

	await user.click(screen.getByRole("button", { name: "Code" }));
	expect(screen.getByRole("textbox", { name: "clone URL" })).toHaveValue(
		"http://localhost:3000/owner/project.git",
	);
	await user.click(screen.getByRole("button", { name: "Copy clone URL" }));
	expect(writeClipboard).toHaveBeenCalledWith(
		"http://localhost:3000/owner/project.git",
	);
	const download = screen.getByRole("link", { name: "Download ZIP" });
	expect(download).toHaveAttribute(
		"href",
		"/owner/project/archive/feature/docs.zip",
	);
	expect(download).toHaveAttribute("download");
});

test("the GitHub CLI tab clones by URL, so gh needs no GH_HOST", async () => {
	const user = userEvent.setup();
	render(<CodeButton owner="owner" name="project" gitRef="main" />);

	await user.click(screen.getByRole("button", { name: "Code" }));
	await user.click(screen.getByRole("tab", { name: "GitHub CLI" }));
	expect(screen.getByRole("textbox", { name: "gh command" })).toHaveValue(
		"gh repo clone http://localhost:3000/owner/project",
	);
});
