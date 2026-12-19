import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link, redirect } from "@tanstack/react-router";
import { SettingsLayout } from "@/components/layout/SettingsLayout";
import { AccessTokensSection } from "@/components/settings/AccessTokensSection";
import { DeveloperSection } from "@/components/settings/DeveloperSection";
import { PasskeysSection } from "@/components/settings/PasskeysSection";
import { PasswordSection } from "@/components/settings/PasswordSection";
import { ProfileSection } from "@/components/settings/ProfileSection";
import { SessionsSection } from "@/components/settings/SessionsSection";
import { TwoFactorSection } from "@/components/settings/TwoFactorSection";
import {
	authAccountsQueryOptions,
	authSessionQueryOptions,
} from "@/lib/query-options";

export const Route = createFileRoute("/settings")({
	// Cache the session in the query client (rather than calling getSession()
	// directly) so the component's useQuery below reads it instantly instead
	// of firing a second, duplicate fetch and rendering blank in the meantime.
	beforeLoad: async ({ context: { queryClient } }) => {
		const session = await queryClient.ensureQueryData(
			authSessionQueryOptions(),
		);
		if (!session?.user) throw redirect({ to: "/login" });
	},
	loader: ({ context: { queryClient } }) =>
		queryClient.ensureQueryData(authAccountsQueryOptions()),
	component: SettingsPage,
});

function SettingsPage() {
	const { data: session } = useQuery(authSessionQueryOptions());
	const { data: accounts } = useQuery(authAccountsQueryOptions());
	const user = session?.user;
	// GitHub-only accounts have no password to change.
	const hasPassword = accounts?.includes("credential");

	if (!user || !session) return null;

	return (
		<div className="page-wrap py-6">
			<SettingsLayout
				title="Settings"
				sections={[
					{
						id: "profile",
						label: "Profile",
						content: <ProfileSection name={user.name} email={user.email} />,
					},
					...(hasPassword
						? [
								{
									id: "password",
									label: "Password",
									content: <PasswordSection />,
								},
							]
						: []),
					{
						id: "two-factor",
						label: "Two-factor authentication",
						content: (
							<TwoFactorSection enabled={user.twoFactorEnabled === true} />
						),
					},
					{ id: "passkeys", label: "Passkeys", content: <PasskeysSection /> },
					{
						id: "sessions",
						label: "Sessions",
						content: <SessionsSection currentToken={session.session.token} />,
					},
					{
						id: "tokens",
						label: "Access tokens",
						content: <AccessTokensSection />,
					},
					{
						id: "developer",
						label: "Developer",
						content: <DeveloperSection />,
					},
					{
						id: "applications",
						label: "OAuth apps",
						content: (
							<p className="text-sm text-muted-foreground">
								<Link to="/settings/developers" className="underline">
									Register an OAuth app
								</Link>
								{" · "}
								<Link to="/settings/applications" className="underline">
									Review authorized apps
								</Link>
							</p>
						),
					},
				]}
			/>
		</div>
	);
}
