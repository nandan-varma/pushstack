import { createServerFn } from "@tanstack/react-start";
import { getRequest } from "@tanstack/react-start/server";

/** Which sign-in methods besides email and password this deployment offers. */
export const getAuthProviders = createServerFn({ method: "GET" }).handler(
	async () => {
		const { githubSignInEnabled } = await import("#/lib/auth");
		return { github: githubSignInEnabled };
	},
);

/** The signed-in user's sign-in methods (`credential` is a password). */
export const getSignInMethods = createServerFn({ method: "GET" }).handler(
	async () => {
		const { auth } = await import("#/lib/auth");
		const accounts = await auth.api.listUserAccounts({
			headers: getRequest().headers,
		});
		return accounts.map((account) => account.providerId);
	},
);
