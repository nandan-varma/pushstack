import { createServerFn } from "@tanstack/react-start";

/** Which sign-in methods besides email and password this deployment offers. */
export const getAuthProviders = createServerFn({ method: "GET" }).handler(
	async () => {
		const { githubSignInEnabled } = await import("#/lib/auth");
		return { github: githubSignInEnabled };
	},
);
