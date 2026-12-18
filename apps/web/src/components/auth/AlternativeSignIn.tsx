import { useQuery } from "@tanstack/react-query";
import { KeyRound } from "lucide-react";
import { useState } from "react";
import { GitHubMark } from "@/components/auth/GitHubMark";
import { LoadingButton } from "@/components/ui/loading-button";
import { authClient } from "@/lib/auth-client";
import { authProvidersQueryOptions } from "@/lib/query-options";

/**
 * GitHub and passkey sign-in above the password form, with an "or" divider.
 * `callbackURL` is where a successful GitHub sign-in lands.
 */
export function AlternativeSignIn({
	callbackURL,
	onPasskey,
	onError,
}: {
	callbackURL: string;
	/** Offers passkey sign-in and runs after it succeeds (sign-in page only). */
	onPasskey?: () => Promise<void>;
	onError: (message: string) => void;
}) {
	const { data: providers } = useQuery(authProvidersQueryOptions());
	const [pending, setPending] = useState<"github" | "passkey" | null>(null);

	if (!providers?.github && !onPasskey) return null;

	const signInWithGitHub = async () => {
		setPending("github");
		const { error } = await authClient.signIn.social({
			provider: "github",
			callbackURL,
			errorCallbackURL: "/login",
		});
		// On success the browser is already leaving for GitHub.
		if (error) {
			onError(error.message || "Could not start sign-in with GitHub");
			setPending(null);
		}
	};

	const signInWithPasskey = async () => {
		if (!onPasskey) return;
		setPending("passkey");
		const { error } = await authClient.signIn.passkey();
		if (error) {
			onError(error.message || "Passkey sign-in failed");
			setPending(null);
			return;
		}
		await onPasskey();
	};

	return (
		<div className="space-y-3">
			{providers?.github && (
				<LoadingButton
					type="button"
					variant="outline"
					className="w-full"
					isLoading={pending === "github"}
					loadingLabel="Redirecting to GitHub…"
					disabled={pending !== null}
					onClick={signInWithGitHub}
				>
					<GitHubMark className="size-4" />
					Continue with GitHub
				</LoadingButton>
			)}
			{onPasskey && (
				<LoadingButton
					type="button"
					variant="outline"
					className="w-full"
					isLoading={pending === "passkey"}
					loadingLabel="Waiting for passkey…"
					disabled={pending !== null}
					onClick={signInWithPasskey}
				>
					<KeyRound />
					Sign in with a passkey
				</LoadingButton>
			)}
			<div className="flex items-center gap-3 text-xs text-muted-foreground">
				<span className="h-px flex-1 bg-border" />
				or
				<span className="h-px flex-1 bg-border" />
			</div>
		</div>
	);
}
