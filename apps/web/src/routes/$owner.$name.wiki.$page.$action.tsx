import { useQuery } from "@tanstack/react-query";
import { createFileRoute, notFound } from "@tanstack/react-router";
import { PageHeader } from "@/components/PageHeader";
import { BackLink } from "@/components/ui/back-link";
import { Skeleton } from "@/components/ui/skeleton";
import { WikiEditor } from "@/components/wiki/WikiEditor";
import { WikiHistory, WikiRevision } from "@/components/wiki/WikiHistory";
import {
	repositoryByNameQueryOptions,
	repositoryWikiHistoryQueryOptions,
	repositoryWikiPageQueryOptions,
	repositoryWikiRevisionQueryOptions,
} from "@/lib/query-options";

const SHA = /^[0-9a-f]{40}$/;

/** GitHub's page actions: `_edit`, `_history`, and a revision by its sha. */
export const Route = createFileRoute("/$owner/$name/wiki/$page/$action")({
	loader: async ({ params, context: { queryClient } }) => {
		const { action } = params;
		if (action !== "_edit" && action !== "_history" && !SHA.test(action)) {
			throw notFound();
		}
		const repo = await queryClient.ensureQueryData(
			repositoryByNameQueryOptions({ owner: params.owner, name: params.name }),
		);
		if (!repo?.hasWiki) throw notFound();
		if (action === "_history") {
			await queryClient.ensureQueryData(
				repositoryWikiHistoryQueryOptions(repo.id, params.page),
			);
		} else if (action === "_edit") {
			await queryClient.ensureQueryData(
				repositoryWikiPageQueryOptions(repo.id, params.page),
			);
		} else {
			await queryClient.ensureQueryData(
				repositoryWikiRevisionQueryOptions(repo.id, params.page, action),
			);
		}
	},
	head: ({ params }) => ({
		meta: [
			{
				title: `${params.action === "_edit" ? "Editing " : params.action === "_history" ? "History of " : ""}${params.page} · ${params.owner}/${params.name} Wiki · PushStack`,
			},
		],
	}),
	component: WikiPageAction,
});

function WikiPageAction() {
	const { owner, name, page, action } = Route.useParams();
	const { data: repo } = useQuery(
		repositoryByNameQueryOptions({ owner, name }),
	);
	if (action === "_edit") return <EditWikiPage />;
	if (!repo) return <Skeleton className="h-64" />;
	return action === "_history" ? (
		<WikiHistory owner={owner} name={name} repoId={repo.id} page={page} />
	) : (
		<WikiRevision
			owner={owner}
			name={name}
			repoId={repo.id}
			page={page}
			sha={action}
		/>
	);
}

function EditWikiPage() {
	const { owner, name, page } = Route.useParams();
	const { data: repo } = useQuery(
		repositoryByNameQueryOptions({ owner, name }),
	);
	const { data } = useQuery({
		...repositoryWikiPageQueryOptions(repo?.id ?? 0, page),
		enabled: !!repo,
	});
	return (
		<div className="space-y-6">
			<BackLink
				to="/$owner/$name/wiki/$page"
				params={{ owner, name, page }}
				label={page}
			/>
			<PageHeader title={`Editing ${page}`} />
			{repo && data?.canEdit ? (
				<WikiEditor
					owner={owner}
					name={name}
					repoId={repo.id}
					page={page}
					initialContent={data.page?.content ?? ""}
				/>
			) : data ? (
				<p className="text-sm text-bjork-text-muted">
					You don't have permission to edit this wiki.
				</p>
			) : (
				<Skeleton className="h-64" />
			)}
		</div>
	);
}
