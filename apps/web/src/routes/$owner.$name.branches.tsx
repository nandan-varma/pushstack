import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import {
	GitBranch,
	GitMerge,
	GitPullRequest,
	GitPullRequestClosed,
	GitPullRequestDraft,
	Search,
	Shield,
	Trash2,
} from "lucide-react";
import { useEffect, useState } from "react";
import { z } from "zod";
import { EmptyState } from "@/components/EmptyState";
import { Panel, PanelHeader } from "@/components/layout/panel";
import { PageHeader } from "@/components/PageHeader";
import { RelativeTime } from "@/components/RelativeTime";
import { RefPager } from "@/components/repo/RefPager";
import { useToast } from "@/components/toast-provider";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { MAX_REF_PAGE, MAX_SEARCH_QUERY_CHARS } from "@/lib/limits";
import { contentQuery } from "@/lib/prefetch";
import {
	queryKeys,
	repositoryBranchListQueryOptions,
	repositoryByNameQueryOptions,
} from "@/lib/query-options";
import { deleteBranch } from "@/server/files";
import type { BranchListItem, BranchPull } from "@/server/refs";

/** Typing pauses this long before the list is searched. */
const SEARCH_DEBOUNCE_MS = 300;

/** GitHub's `/{owner}/{repo}/branches`: the default branch first, then by name. */
export const Route = createFileRoute("/$owner/$name/branches")({
	validateSearch: z.object({
		page: z.number().int().min(1).max(MAX_REF_PAGE).optional().catch(undefined),
		query: z.string().max(MAX_SEARCH_QUERY_CHARS).optional().catch(undefined),
	}),
	loaderDeps: ({ search }) => ({
		page: search.page ?? 1,
		query: search.query ?? "",
	}),
	loader: async ({ params, deps, context: { queryClient } }) => {
		const repo = await queryClient.ensureQueryData(
			repositoryByNameQueryOptions({ owner: params.owner, name: params.name }),
		);
		if (repo) {
			contentQuery(
				queryClient,
				repositoryBranchListQueryOptions(repo.id, deps.page, deps.query),
			);
		}
	},
	head: ({ params }) => ({
		meta: [{ title: `Branches · ${params.owner}/${params.name}` }],
	}),
	component: BranchesPage,
});

function BranchesPage() {
	const { owner, name } = Route.useParams();
	const { page = 1, query = "" } = Route.useSearch();
	const navigate = useNavigate({ from: Route.fullPath });
	const [draft, setDraft] = useState(query);
	const { data: repo } = useQuery(
		repositoryByNameQueryOptions({ owner, name }),
	);
	const { data, isPending } = useQuery({
		...repositoryBranchListQueryOptions(repo?.id ?? 0, page, query),
		enabled: !!repo,
	});

	useEffect(() => {
		if (draft.trim() === query) return;
		const timer = setTimeout(() => {
			navigate({
				search: { query: draft.trim() || undefined },
				replace: true,
			});
		}, SEARCH_DEBOUNCE_MS);
		return () => clearTimeout(timer);
	}, [draft, query, navigate]);

	return (
		<div className="space-y-6">
			<PageHeader title="Branches" meta={data?.total} />
			<div className="relative max-w-md">
				<Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-bjork-text-soft" />
				<Input
					value={draft}
					onChange={(event) => setDraft(event.target.value)}
					placeholder="Search branches…"
					aria-label="Search branches"
					maxLength={MAX_SEARCH_QUERY_CHARS}
					className="pl-9"
				/>
			</div>
			{isPending || !repo || !data ? (
				<Skeleton className="h-[480px]" />
			) : data.branches.length === 0 ? (
				<EmptyState
					icon={<GitBranch />}
					title={query ? "No branches match" : "No branches yet"}
					message={
						query
							? `Nothing is named like “${query}”.`
							: "Push a branch to see it here."
					}
				/>
			) : (
				<>
					<Panel>
						<PanelHeader title={query ? "Matching branches" : "All branches"} />
						<ul className="divide-y divide-bjork-border-muted">
							{data.branches.map((branch) => (
								<BranchRow
									key={branch.name}
									owner={owner}
									name={name}
									repoId={repo.id}
									defaultBranch={repo.defaultBranch}
									canWrite={repo.viewer.canWrite}
									branch={branch}
								/>
							))}
						</ul>
					</Panel>
					<RefPager
						page={page}
						lastPage={Math.max(1, Math.ceil(data.total / data.pageSize))}
						onPage={(next) =>
							navigate({ search: (prev) => ({ ...prev, page: next }) })
						}
					/>
				</>
			)}
		</div>
	);
}

function BranchRow({
	owner,
	name,
	repoId,
	defaultBranch,
	canWrite,
	branch,
}: {
	owner: string;
	name: string;
	repoId: number;
	defaultBranch: string;
	canWrite: boolean;
	branch: BranchListItem;
}) {
	const queryClient = useQueryClient();
	const { toast } = useToast();
	const remove = useMutation({
		mutationFn: () => deleteBranch({ data: { repoId, name: branch.name } }),
		onSuccess: async () => {
			toast(`Deleted branch ${branch.name}`, "success");
			await queryClient.invalidateQueries({
				queryKey: queryKeys.repoBranches(repoId),
			});
		},
		onError: (err: Error) =>
			toast(err.message || "Failed to delete branch", "error"),
	});
	return (
		<li className="flex flex-wrap items-center gap-x-4 gap-y-2 px-5 py-3">
			<div className="min-w-0 flex-1 basis-64">
				<div className="flex min-w-0 items-center gap-2">
					<Link
						to="/$owner/$name/tree/$branch/$"
						params={{ owner, name, branch: branch.name, _splat: "" }}
						className="truncate font-mono text-sm font-medium text-bjork-accent hover:underline"
					>
						{branch.name}
					</Link>
					{branch.isDefault && <Badge variant="outline">Default</Badge>}
					{branch.protected && (
						<Shield
							className="size-3.5 shrink-0 text-bjork-text-soft"
							aria-label="Protected"
						/>
					)}
				</div>
				<p className="mt-0.5 truncate text-xs text-bjork-text-muted">
					Updated <RelativeTime date={branch.commit.createdAt} /> by{" "}
					{branch.commit.authorName}
				</p>
			</div>
			{branch.aheadBehind && (
				<AheadBehindBar
					ahead={branch.aheadBehind.ahead}
					behind={branch.aheadBehind.behind}
					complete={branch.aheadBehind.complete}
				/>
			)}
			<div className="flex w-36 shrink-0 justify-end">
				{branch.pull ? (
					<PullChip owner={owner} name={name} pull={branch.pull} />
				) : (
					!branch.isDefault && (
						<Link
							to="/$owner/$name/compare/$"
							params={{
								owner,
								name,
								_splat: `${defaultBranch}...${branch.name}`,
							}}
						>
							<Button size="sm" variant="outline">
								New pull request
							</Button>
						</Link>
					)
				)}
			</div>
			<div className="flex w-8 shrink-0 justify-end">
				{canWrite && !branch.isDefault && (
					<Button
						size="icon"
						variant="ghost"
						aria-label={`Delete branch ${branch.name}`}
						disabled={remove.isPending}
						onClick={() => {
							if (window.confirm(`Delete branch ${branch.name}?`))
								remove.mutate();
						}}
					>
						<Trash2 className="size-4" />
					</Button>
				)}
			</div>
		</li>
	);
}

/** GitHub's behind|ahead bar against the default branch, split at the middle. */
function AheadBehindBar({
	ahead,
	behind,
	complete,
}: {
	ahead: number;
	behind: number;
	complete: boolean;
}) {
	const largest = Math.max(ahead, behind, 1);
	const suffix = complete ? "" : "+";
	return (
		<div
			className="grid w-40 shrink-0 grid-cols-2 gap-x-px text-xs tabular-nums text-bjork-text-muted"
			title={`${behind}${suffix} behind, ${ahead}${suffix} ahead of the default branch`}
		>
			<span className="pr-1.5 text-right">
				{behind}
				{suffix}
			</span>
			<span className="pl-1.5">
				{ahead}
				{suffix}
			</span>
			<span className="flex h-1 justify-end overflow-hidden rounded-l-full bg-bjork-surface-muted">
				<span
					className="h-full bg-bjork-text-soft"
					style={{ width: `${(behind / largest) * 100}%` }}
				/>
			</span>
			<span className="h-1 overflow-hidden rounded-r-full bg-bjork-surface-muted">
				<span
					className="block h-full bg-bjork-accent"
					style={{ width: `${(ahead / largest) * 100}%` }}
				/>
			</span>
		</div>
	);
}

function PullChip({
	owner,
	name,
	pull,
}: {
	owner: string;
	name: string;
	pull: BranchPull;
}) {
	const Icon =
		pull.state === "merged"
			? GitMerge
			: pull.state === "closed"
				? GitPullRequestClosed
				: pull.isDraft
					? GitPullRequestDraft
					: GitPullRequest;
	const tone =
		pull.state === "merged"
			? "text-purple-600 dark:text-purple-400"
			: pull.state === "closed"
				? "text-red-600 dark:text-red-400"
				: pull.isDraft
					? "text-bjork-text-soft"
					: "text-green-600 dark:text-green-400";
	return (
		<Link
			to="/$owner/$name/pull/$id/{-$tab}"
			params={{ owner, name, id: String(pull.number) }}
			className="inline-flex items-center gap-1 text-sm text-bjork-text-medium hover:underline"
		>
			<Icon className={`size-4 ${tone}`} />#{pull.number}
		</Link>
	);
}
