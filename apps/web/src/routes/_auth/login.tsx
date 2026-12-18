import { useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { AlternativeSignIn } from "@/components/auth/AlternativeSignIn";
import { TwoFactorChallenge } from "@/components/auth/TwoFactorChallenge";
import { AuthFormShell } from "@/components/auth-form-shell";
import { ErrorAlert } from "@/components/ui/error-alert";
import { FormField } from "@/components/ui/form-field";
import { Input } from "@/components/ui/input";
import { LoadingButton } from "@/components/ui/loading-button";
import { authClient } from "@/lib/auth-client";
import { queryKeys } from "@/lib/query-options";
import { safeInternalPath } from "@/lib/safe-redirect";

export const Route = createFileRoute("/_auth/login")({
	// Where to return after signing in (a consent page, say). Only a path on
	// this site is followed; see lib/safe-redirect.ts.
	// `error` is set by Better Auth when a GitHub sign-in fails and returns here.
	validateSearch: (
		search: Record<string, unknown>,
	): { redirect?: string; error?: string } => ({
		...(typeof search.redirect === "string"
			? { redirect: search.redirect }
			: {}),
		...(typeof search.error === "string" ? { error: search.error } : {}),
	}),
	component: LoginPage,
});

function LoginPage() {
	const navigate = useNavigate();
	const { redirect, error: callbackError } = Route.useSearch();
	const queryClient = useQueryClient();
	const [identifier, setIdentifier] = useState("");
	const [password, setPassword] = useState("");
	const [error, setError] = useState(
		callbackError ? `Sign-in with GitHub failed (${callbackError})` : "",
	);
	const [twoFactor, setTwoFactor] = useState(false);
	const [errorCode, setErrorCode] = useState("");
	const [loading, setLoading] = useState(false);
	const [resendStatus, setResendStatus] = useState<"idle" | "sending" | "sent">(
		"idle",
	);

	const handleResend = async () => {
		if (!identifier.includes("@")) return;
		setResendStatus("sending");
		try {
			await authClient.sendVerificationEmail(
				{ email: identifier },
				{
					onSuccess: () => setResendStatus("sent"),
					onError: (ctx) => {
						setError(
							ctx.error.message || "Failed to resend verification email",
						);
						setResendStatus("idle");
					},
				},
			);
		} catch {
			setError("Failed to resend verification email");
			setResendStatus("idle");
		}
	};

	// Offer saved passkeys in the username field's autofill, where supported.
	// Runs once: the autofill request lives as long as the page.
	// biome-ignore lint/correctness/useExhaustiveDependencies: see above
	useEffect(() => {
		let cancelled = false;
		void (async () => {
			if (
				typeof PublicKeyCredential === "undefined" ||
				!(await PublicKeyCredential.isConditionalMediationAvailable?.())
			)
				return;
			const { data } = await authClient.signIn.passkey({ autoFill: true });
			if (data && !cancelled) await handleSuccess();
		})();
		return () => {
			cancelled = true;
		};
	}, []);

	const handleSuccess = async () => {
		await queryClient.invalidateQueries({ queryKey: queryKeys.authSession });
		const target = safeInternalPath(redirect);
		if (target) {
			navigate({ href: target });
		} else {
			navigate({ to: "/dashboard" });
		}
	};

	const handleSubmit = async (e: React.FormEvent) => {
		e.preventDefault();
		setError("");
		setErrorCode("");
		setResendStatus("idle");
		setLoading(true);

		const onError = (ctx: { error: { message?: string; code?: string } }) => {
			setError(ctx.error.message || "Login failed");
			setErrorCode(ctx.error.code || "");
			setLoading(false);
		};

		const onSuccess = async (ctx: { data: unknown }) => {
			const data = ctx.data as { twoFactorRedirect?: boolean } | null;
			if (data?.twoFactorRedirect) {
				setLoading(false);
				setTwoFactor(true);
				return;
			}
			await handleSuccess();
		};

		try {
			const isEmail = identifier.includes("@");

			if (isEmail) {
				await authClient.signIn.email(
					{ email: identifier, password },
					{ onSuccess, onError },
				);
			} else {
				await authClient.signIn.username(
					{ username: identifier, password },
					{ onSuccess, onError },
				);
			}
		} catch {
			setError("An unexpected error occurred");
			setLoading(false);
		}
	};

	if (twoFactor) {
		return <TwoFactorChallenge onSuccess={handleSuccess} />;
	}

	return (
		<AuthFormShell
			title="Welcome back"
			subtitle="Sign in to your PushStack account"
			footer={
				<>
					Don't have an account?{" "}
					<Link
						to="/signup"
						className="font-medium text-primary hover:underline"
					>
						Create one
					</Link>
				</>
			}
		>
			<AlternativeSignIn
				callbackURL={safeInternalPath(redirect) ?? "/dashboard"}
				onPasskey={handleSuccess}
				onError={setError}
			/>
			<form onSubmit={handleSubmit} className="mt-3 space-y-3">
				<FormField label="Email or username" htmlFor="identifier">
					<Input
						id="identifier"
						type="text"
						placeholder="you@example.com"
						value={identifier}
						onChange={(e) => setIdentifier(e.target.value)}
						required
						autoComplete="username webauthn"
					/>
				</FormField>

				<FormField label="Password" htmlFor="password">
					<div className="flex items-center justify-between">
						<span />
						<Link
							to="/password_reset"
							className="text-xs text-primary hover:underline"
						>
							Forgot password?
						</Link>
					</div>
					<Input
						id="password"
						type="password"
						placeholder="••••••••"
						value={password}
						onChange={(e) => setPassword(e.target.value)}
						required
						autoComplete="current-password"
					/>
				</FormField>

				<ErrorAlert message={error} />
				{errorCode === "EMAIL_NOT_VERIFIED" && identifier.includes("@") && (
					<p className="text-sm text-muted-foreground">
						{resendStatus === "sent" ? (
							"Verification email sent — check your inbox."
						) : (
							<button
								type="button"
								onClick={handleResend}
								disabled={resendStatus === "sending"}
								className="font-medium text-primary hover:underline disabled:opacity-60"
							>
								{resendStatus === "sending"
									? "Sending…"
									: "Resend verification email"}
							</button>
						)}
					</p>
				)}

				<LoadingButton
					type="submit"
					className="w-full"
					isLoading={loading}
					loadingLabel="Signing in…"
				>
					Sign in
				</LoadingButton>
			</form>
		</AuthFormShell>
	);
}
