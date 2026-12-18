import { useState } from "react";
import { AuthFormShell } from "@/components/auth-form-shell";
import { ErrorAlert } from "@/components/ui/error-alert";
import { FormField } from "@/components/ui/form-field";
import { Input } from "@/components/ui/input";
import { LoadingButton } from "@/components/ui/loading-button";
import { authClient } from "@/lib/auth-client";

/** The second sign-in step: an authenticator code, or a recovery code. */
export function TwoFactorChallenge({
	onSuccess,
}: {
	onSuccess: () => Promise<void>;
}) {
	const [mode, setMode] = useState<"totp" | "recovery">("totp");
	const [code, setCode] = useState("");
	const [error, setError] = useState("");
	const [loading, setLoading] = useState(false);

	const handleSubmit = async (e: React.FormEvent) => {
		e.preventDefault();
		setError("");
		setLoading(true);
		const { error } =
			mode === "totp"
				? await authClient.twoFactor.verifyTotp({
						code: code.replace(/\s/g, ""),
						trustDevice: true,
					})
				: await authClient.twoFactor.verifyBackupCode({
						code: code.trim(),
						trustDevice: true,
					});
		if (error) {
			setError(error.message || "That code didn't work");
			setLoading(false);
			return;
		}
		await onSuccess();
	};

	const switchMode = () => {
		setMode(mode === "totp" ? "recovery" : "totp");
		setCode("");
		setError("");
	};

	return (
		<AuthFormShell
			title="Two-factor authentication"
			subtitle={
				mode === "totp"
					? "Enter the 6-digit code from your authenticator app."
					: "Enter one of your recovery codes. Each code works once."
			}
		>
			<form onSubmit={handleSubmit} className="space-y-3">
				<FormField
					label={mode === "totp" ? "Authentication code" : "Recovery code"}
					htmlFor="two-factor-code"
				>
					<Input
						id="two-factor-code"
						value={code}
						onChange={(e) => setCode(e.target.value)}
						required
						autoFocus
						autoComplete="one-time-code"
						inputMode={mode === "totp" ? "numeric" : "text"}
						placeholder={mode === "totp" ? "123456" : "xxxxx-xxxxx"}
						className="font-mono tracking-widest"
					/>
				</FormField>
				<ErrorAlert message={error} />
				<LoadingButton
					type="submit"
					className="w-full"
					isLoading={loading}
					loadingLabel="Verifying…"
				>
					Verify
				</LoadingButton>
			</form>
			<button
				type="button"
				onClick={switchMode}
				className="mt-4 text-sm font-medium text-primary hover:underline"
			>
				{mode === "totp"
					? "Use a recovery code instead"
					: "Use your authenticator app instead"}
			</button>
		</AuthFormShell>
	);
}
