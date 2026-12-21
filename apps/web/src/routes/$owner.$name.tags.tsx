import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { FileArchive, Tag as TagIcon } from "lucide-react";
import { z } from "zod";
import { EmptyState } from "@/components/EmptyState";
import { Panel, PanelHeader } from "@/components/layout/panel";
import { PageHeader } from "@/components/PageHeader";
import { RelativeTime } from "@/components/RelativeTime";
import { RefPager } from "@/components/repo/RefPager";
import { Skeleton } from "@/components/ui/skeleton";
import { MAX_REF_PAGE } from "@/lib/limits";
import { contentQuery } from "@/lib/prefetch";
import {
	repositoryByNameQueryOptions,
	repositoryTagListQueryOptions,
} from "@/lib/query-options";
import type { TagListItem } from "@/server/refs";

/** GitHub's `/{owner}/{repo}/tags`: newest version first, with source archives. */
export const Route = createFileRoute("/$owner/$name/tags")({
	validateSearch: z.object({
		page: z.number().int().min(1).max(MAX_REF_PAGE).optional().catch(undefined),
	}),
	loaderDeps: ({ search }) => ({ page: search.page ?? 1 }),
	loader: async ({ params, deps, context: { queryClient } }) => {
		const repo = await queryClient.ensureQueryData(
			repositoryByNameQueryOptions({ owner: params.owner, name: params.name }),
		);
		if (repo) {
			contentQuery(
				queryClient,
				repositoryTagListQueryOptions(repo.id, deps.page),
			);
		}
	},
	head: ({ params }) => ({
		meta: [{ title: `Tags · ${params.owner}/${params.name}` }],
	}),
	component: TagsPage,
});

function TagsPage() {
	const { owner, name } = Route.useParams();
	const { page = 1 } = Route.useSearch();
	const navigate = useNavigate({ from: Route.fullPath });
	const { data: repo } = useQuery(
		repositoryByNameQueryOptions({ owner, name }),
	);
	const { data, isPending } = useQuery({
		...repositoryTagListQueryOptions(repo?.id ?? 0, page),
		enabled: !!repo,
	});
	return (
		<div className="space-y-6">
			<PageHeader
				title="Tags"
				meta={data?.total}
				actions={
					<Link
						to="/$owner/$name/releases"
						params={{ owner, name }}
						className="text-sm text-bjork-accent hover:underline"
					>
						Releases
					</Link>
				}
			/>
			{isPending || !repo || !data ? (
				<Skeleton className="h-[480px]" />
			) : data.tags.length === 0 ? (
				<EmptyState
					icon={<TagIcon />}
					title="No tags yet"
					message="Tags mark specific points in history, such as a version you shipped."
				/>
			) : (
				<>
					<Panel>
						<PanelHeader title="Tags" />
						<ul className="divide-y divide-bjork-border-muted">
							{data.tags.map((tag) => (
								<TagRow key={tag.name} owner={owner} name={name} tag={tag} />
							))}
						</ul>
					</Panel>
					<RefPager
						page={page}
						lastPage={Math.max(1, Math.ceil(data.total / data.pageSize))}
						onPage={(next) => navigate({ search: { page: next } })}
					/>
				</>
			)}
		</div>
	);
}

function TagRow({
	owner,
	name,
	tag,
}: {
	owner: string;
	name: string;
	tag: TagListItem;
}) {
	const archive = (format: "zip" | "tar.gz") =>
		`/${owner}/${name}/archive/refs/tags/${tag.name.split("/").map(encodeURIComponent).join("/")}.${format}`;
	return (
		<li className="flex flex-wrap items-center gap-x-4 gap-y-2 px-5 py-3">
			<div className="min-w-0 flex-1 basis-64">
				<div className="flex min-w-0 items-center gap-2">
					<Link
						to="/$owner/$name/tree/$branch/$"
						params={{ owner, name, branch: tag.name, _splat: "" }}
						className="truncate font-mono text-sm font-medium text-bjork-accent hover:underline"
					>
						{tag.name}
					</Link>
					{tag.release && (
						<Link
							to="/$owner/$name/releases/tag/$"
							params={{ owner, name, _splat: tag.name }}
							className="truncate text-xs text-bjork-text-muted hover:underline"
						>
							{tag.release.name || "Release"}
						</Link>
					)}
				</div>
				<p className="mt-0.5 flex flex-wrap items-center gap-x-3 text-xs text-bjork-text-muted">
					<RelativeTime date={tag.commit.createdAt} />
					<Link
						to="/$owner/$name/commit/$sha"
						params={{ owner, name, sha: tag.commit.sha }}
						className="font-mono hover:underline"
					>
						{tag.commit.sha.slice(0, 7)}
					</Link>
				</p>
			</div>
			<div className="flex shrink-0 items-center gap-3 text-xs">
				{(["zip", "tar.gz"] as const).map((format) => (
					<a
						key={format}
						href={archive(format)}
						rel="nofollow"
						className="inline-flex items-center gap-1 text-bjork-text-medium hover:underline"
					>
						<FileArchive className="size-3.5" />
						{format}
					</a>
				))}
			</div>
		</li>
	);
}
