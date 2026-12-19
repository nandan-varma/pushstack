import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { QrCode } from "@/components/auth/QrCode";
import { CopyField } from "@/components/CopyField";
import { Section } from "@/components/Section";
import { Button } from "@/components/ui/button";
import { FieldError } from "@/components/ui/field-error";
import { FormField } from "@/components/ui/form-field";
import { Input } from "@/components/ui/input";
import { LoadingButton } from "@/components/ui/loading-button";
import { useCopyToClipboard } from "@/hooks/use-copy-to-clipboard";
import { authClient } from "@/lib/auth-client";
import { authAccountsQueryOptions, queryKeys } from "@/lib/query-options";

type Step =
	| { kind: "idle" }
	| { kind: "scan"; totpURI: string; backupCodes: string[] }
	| { kind: "codes"; backupCodes: string[] };

/** The base32 secret inside an otpauth:// URI, for typing in by hand. */
function secretOf(totpURI: string): string {
	return new URL(totpURI).searchParams.get("secret") ?? "";
}

function RecoveryCodes({ codes }: { codes: string[] }) {
	const { copied, copy } = useCopyToClipboard();
	return (
		<div className="space-y-3">
			<p className="text-sm text-bjork-text-muted">
				Save these recovery codes somewhere safe. Each one signs you in once if
				you lose your authenticator. They won't be shown again.
			</p>
			<ul className="grid grid-cols-2 gap-x-6 gap-y-1 rounded-lg border border-border bg-muted/40 p-3 font-mono text-sm sm:max-w-sm">
				{codes.map((code) => (
					<li key={code}>{code}</li>
				))}
			</ul>
			<Button
				variant="outline"
				size="sm"
				onClick={() => copy(codes.join("\n"))}
			>
				{copied ? "Copied" : "Copy codes"}
			</Button>
		</div>
	);
}

export function TwoFactorSection({ enabled }: { enabled: boolean }) {
	const queryClient = useQueryClient();
	const { data: accounts } = useQuery(authAccountsQueryOptions());
	const hasPassword = accounts?.some((a) => a.providerId === "credential");
	const [isEnabled, setIsEnabled] = useState(enabled);
	const [step, setStep] = useState<Step>({ kind: "idle" });
	const [password, setPassword] = useState("");
	const [code, setCode] = useState("");
	const [error, setError] = useState("");
	const [pending, setPending] = useState<string | null>(null);

	const passwordArg = hasPassword ? { password } : {};

	const run = async (
		name: string,
		action: () => Promise<{ error: { message?: string } | null }>,
		after?: () => void,
	) => {
		setError("");
		setPending(name);
		const { error } = await action();
		setPending(null);
		if (error) {
			setError(error.message || "Something went wrong");
			return;
		}
		after?.();
	};

	const start = () =>
		run("enable", async () => {
			const { data, error } = await authClient.twoFactor.enable({
				...(passwordArg as { password: string }),
				method: "totp",
			});
			if (data?.method === "totp")
				setStep({
					kind: "scan",
					totpURI: data.totpURI,
					backupCodes: data.backupCodes,
				});
			return { error };
		});

	const verify = () =>
		step.kind === "scan" &&
		run(
			"verify",
			() => authClient.twoFactor.verifyTotp({ code: code.replace(/\s/g, "") }),
			() => {
				setIsEnabled(true);
				setStep({ kind: "codes", backupCodes: step.backupCodes });
				setPassword("");
				setCode("");
				void queryClient.invalidateQueries({ queryKey: queryKeys.authSession });
			},
		);

	const regenerate = () =>
		run("regenerate", async () => {
			const { data, error } = await authClient.twoFactor.generateBackupCodes(
				passwordArg as { password: string },
			);
			if (data) setStep({ kind: "codes", backupCodes: data.backupCodes });
			return { error };
		});

	const disable = () =>
		run(
			"disable",
			() => authClient.twoFactor.disable(passwordArg as { password: string }),
			() => {
				setIsEnabled(false);
				setStep({ kind: "idle" });
				setPassword("");
				void queryClient.invalidateQueries({ queryKey: queryKeys.authSession });
			},
		);

	const passwordField = hasPassword && step.kind !== "scan" && (
		<FormField label="Password" htmlFor="two-factor-password">
			<Input
				id="two-factor-password"
				type="password"
				value={password}
				autoComplete="current-password"
				onChange={(e) => setPassword(e.target.value)}
				className="sm:max-w-sm"
			/>
		</FormField>
	);

	return (
		<Section
			title="Two-factor authentication"
			description={
				isEnabled
					? "On. Signing in asks for a code from your authenticator app."
					: "Ask for a code from an authenticator app when you sign in. Personal access tokens are not affected."
			}
		>
			<div className="space-y-4">
				{step.kind === "scan" ? (
					<div className="space-y-4">
						<div className="flex flex-col gap-4 sm:flex-row sm:items-start">
							<QrCode
								value={step.totpURI}
								label="QR code for your authenticator app"
							/>
							<div className="min-w-0 space-y-2 text-sm text-bjork-text-muted">
								<p>
									Scan the code with an authenticator app, or enter this key by
									hand:
								</p>
								<CopyField value={secretOf(step.totpURI)} label="Copy key" />
							</div>
						</div>
						<FormField label="Code from the app" htmlFor="two-factor-verify">
							<Input
								id="two-factor-verify"
								value={code}
								inputMode="numeric"
								autoComplete="one-time-code"
								placeholder="123456"
								onChange={(e) => setCode(e.target.value)}
								className="font-mono tracking-widest sm:max-w-40"
							/>
						</FormField>
						<div className="flex gap-2">
							<LoadingButton
								onClick={verify}
								isLoading={pending === "verify"}
								loadingLabel="Verifying…"
								disabled={code.trim().length < 6}
							>
								Turn on
							</LoadingButton>
							<Button variant="ghost" onClick={() => setStep({ kind: "idle" })}>
								Cancel
							</Button>
						</div>
					</div>
				) : (
					<>
						{step.kind === "codes" && (
							<RecoveryCodes codes={step.backupCodes} />
						)}
						{passwordField}
						<div className="flex flex-wrap gap-2">
							{isEnabled ? (
								<>
									<LoadingButton
										variant="outline"
										onClick={regenerate}
										isLoading={pending === "regenerate"}
										loadingLabel="Generating…"
										disabled={hasPassword && !password}
									>
										New recovery codes
									</LoadingButton>
									<LoadingButton
										variant="destructive"
										onClick={disable}
										isLoading={pending === "disable"}
										loadingLabel="Turning off…"
										disabled={hasPassword && !password}
									>
										Turn off
									</LoadingButton>
								</>
							) : (
								<LoadingButton
									onClick={start}
									isLoading={pending === "enable"}
									loadingLabel="Starting…"
									disabled={
										accounts === undefined || (hasPassword && !password)
									}
								>
									Set up authenticator app
								</LoadingButton>
							)}
						</div>
					</>
				)}
				<FieldError>{error}</FieldError>
			</div>
		</Section>
	);
}
