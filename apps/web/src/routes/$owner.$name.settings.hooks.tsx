import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { SettingsLayout } from "@/components/layout/SettingsLayout";
import { WebhooksSettings } from "@/components/repo/settings/WebhooksSettings";
import { RepoSettingsNav } from "@/components/settings/RepoSettingsNav";
import { repositoryByNameQueryOptions } from "@/lib/query-options";

export const Route = createFileRoute("/$owner/$name/settings/hooks")({
	component: WebhooksSettingsPage,
});

function WebhooksSettingsPage() {
	const { owner, name } = Route.useParams();
	const { data: repo } = useQuery(
		repositoryByNameQueryOptions({ owner, name }),
	);

	if (!repo) return null;

	return (
		<SettingsLayout
			title="Webhooks"
			actions={<RepoSettingsNav owner={owner} name={name} />}
			sections={[
				{
					id: "hooks",
					label: "Webhooks",
					content: <WebhooksSettings repoId={repo.id} />,
				},
			]}
		/>
	);
}
