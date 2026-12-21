import { type QueryClient, useQuery } from "@tanstack/react-query";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { Compass, Search } from "lucide-react";
import { useEffect, useState } from "react";
import { EmptyState } from "@/components/EmptyState";
import { FilterTabs } from "@/components/FilterTabs";
import { LabelChip } from "@/components/LabelChip";
import { Panel, PanelHeader } from "@/components/layout/panel";
import { RelativeTime } from "@/components/RelativeTime";
import { RepositoryRow } from "@/components/repo/RepositoryList";
import { StatusIcon } from "@/components/thread-list/ThreadList";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import {
	searchIssuesQueryOptions,
	searchRepositoriesQueryOptions,
	searchUsersQueryOptions,
} from "@/lib/query-options";
import { getInitials } from "@/lib/utils/avatar";
import type {
	searchIssues,
	searchRepositories,
	searchUsers,
} from "@/server/search";

/** GitHub's `type` values for the search tabs. */
type SearchType = "repositories" | "issues" | "pullrequests" | "users";
const SEARCH_TYPES: readonly SearchType[] = [
	"repositories",
	"issues",
	"pullrequests",
	"users",
];
/** The longest query the search accepts (server functions validate the same). */
const MAX_QUERY = 100;

function searchTypeOf(value: unknown): SearchType | undefined {
	return SEARCH_TYPES.find((type) => type !== "repositories" && type === value);
}

/** The visible tab's results, for the server render. */
function ensureActiveResults(
	queryClient: QueryClient,
	type: SearchType,
	q: string,
): Promise<unknown> {
	switch (type) {
		case "users":
			return queryClient.ensureQueryData(searchUsersQueryOptions(q));
		case "issues":
			return queryClient.ensureQueryData(searchIssuesQueryOptions("issue", q));
		case "pullrequests":
			return queryClient.ensureQueryData(searchIssuesQueryOptions("pr", q));
		default:
			return queryClient.ensureQueryData(searchRepositoriesQueryOptions(q));
	}
}

export const Route = createFileRoute("/search")({
	component: SearchPage,
	validateSearch: (
		search: Record<string, unknown>,
	): { q?: string; type?: SearchType } => ({
		q: typeof search.q === "string" && search.q ? search.q : undefined,
		type: searchTypeOf(search.type),
	}),
	loaderDeps: ({ search }) => ({ q: search.q, type: search.type }),
	loader: async ({ context: { queryClient }, deps }) => {
		if (!deps.q) return;
		// Prefetch only the visible tab during SSR; the other tabs' queries
		// (needed for their result counts) stream in client-side.
		await ensureActiveResults(queryClient, deps.type ?? "repositories", deps.q);
	},
});

function SearchPage() {
	const { q = "", type = "repositories" } = Route.useSearch();
	const navigate = useNavigate({ from: Route.fullPath });
	const [inputValue, setInputValue] = useState(q);

	useEffect(() => {
		setInputValue(q);
	}, [q]);

	const repoResults = useQuery({
		...searchRepositoriesQueryOptions(q),
		enabled: q.length > 0,
	});
	const userResults = useQuery({
		...searchUsersQueryOptions(q),
		enabled: q.length > 0,
	});
	const issueResults = useQuery({
		...searchIssuesQueryOptions("issue", q),
		enabled: q.length > 0,
	});
	const pullResults = useQuery({
		...searchIssuesQueryOptions("pr", q),
		enabled: q.length > 0,
	});

	const handleSubmit = (event: React.FormEvent) => {
		event.preventDefault();
		const query = inputValue.trim();
		if (!query) return;
		navigate({
			search: { q: query, type: searchTypeOf(type) },
		});
	};

	const active = {
		repositories: repoResults,
		issues: issueResults,
		pullrequests: pullResults,
		users: userResults,
	}[type];

	return (
		<div className="page-wrap space-y-4 py-6">
			<h1 className="sr-only">Search</h1>
			<search className="block max-w-2xl">
				<form onSubmit={handleSubmit} className="relative">
					<Search
						aria-hidden="true"
						className="pointer-events-none absolute top-1/2 left-4 z-10 size-5 -translate-y-1/2 text-bjork-text-soft"
					/>
					<Input
						type="search"
						value={inputValue}
						onChange={(e) => setInputValue(e.target.value)}
						placeholder="Search repositories, issues, pull requests and people"
						maxLength={MAX_QUERY}
						aria-label="Search query"
						className="h-12 pl-12 text-base md:text-[15px]"
					/>
					<button type="submit" className="sr-only">
						Search
					</button>
				</form>
			</search>

			{q ? (
				<Panel aria-labelledby="search-results-heading">
					<h2 id="search-results-heading" className="sr-only">
						Results for {q}
					</h2>
					<PanelHeader>
						<FilterTabs<SearchType>
							variant="inline"
							label="Result type"
							tabs={[
								{
									value: "repositories",
									label: "Repositories",
									count: repoResults.data?.length,
								},
								{
									value: "issues",
									label: "Issues",
									count: issueResults.data?.total,
								},
								{
									value: "pullrequests",
									label: "Pull requests",
									count: pullResults.data?.total,
								},
								{
									value: "users",
									label: "People",
									count: userResults.data?.length,
								},
							]}
							activeTab={type}
							onTabChange={(next) =>
								navigate({
									search: { q, type: searchTypeOf(next) },
									replace: true,
								})
							}
						/>
					</PanelHeader>
					{active.isLoading ? (
						<ul aria-busy="true" className="divide-y divide-bjork-border-muted">
							{[1, 2, 3].map((i) => (
								<li key={i} className="flex h-12 items-center gap-4 px-4">
									<Skeleton className="h-3.5 w-40" />
									<Skeleton className="h-3 flex-1" />
								</li>
							))}
						</ul>
					) : active.isError ? (
						<EmptyState
							bare
							variant="error"
							message={
								active.error instanceof Error && active.error.message
									? active.error.message
									: "Search failed."
							}
							action={
								<Button variant="outline" onClick={() => active.refetch()}>
									Try again
								</Button>
							}
						/>
					) : type === "repositories" ? (
						<RepositoryResults
							repositories={repoResults.data ?? []}
							query={q}
						/>
					) : type === "issues" || type === "pullrequests" ? (
						<ThreadResults
							results={
								(type === "issues" ? issueResults : pullResults).data?.items ??
								[]
							}
							noun={type === "issues" ? "issues" : "pull requests"}
							query={q}
						/>
					) : (
						<UserResults users={userResults.data ?? []} query={q} />
					)}
				</Panel>
			) : (
				<EmptyState
					icon={<Compass />}
					title="Explore PushStack"
					message="Search repositories, issues and pull requests (with GitHub's qualifiers, such as repo: or label:), or find people by username."
				/>
			)}
		</div>
	);
}

function RepositoryResults({
	repositories,
	query,
}: {
	repositories: Awaited<ReturnType<typeof searchRepositories>>;
	query: string;
}) {
	if (repositories.length === 0) {
		return <EmptyState bare message={`No repositories match “${query}”.`} />;
	}
	return (
		<ul className="divide-y divide-bjork-border-muted">
			{repositories.map((repo) => (
				<RepositoryRow key={repo.id} repo={repo} />
			))}
		</ul>
	);
}

function ThreadResults({
	results,
	noun,
	query,
}: {
	results: Awaited<ReturnType<typeof searchIssues>>["items"];
	noun: string;
	query: string;
}) {
	if (results.length === 0) {
		return <EmptyState bare message={`No ${noun} match “${query}”.`} />;
	}
	return (
		<ul className="divide-y divide-bjork-border-muted">
			{results.map((thread) => {
				const isPull = thread.kind === "pull_request";
				return (
					<li
						key={thread.id}
						className="flex items-start gap-3 px-4 py-3 transition-[background-color] duration-150 hover:bg-bjork-surface-hover"
					>
						<StatusIcon
							kind={isPull ? "pull" : "issue"}
							status={
								isPull && thread.draft && thread.status === "open"
									? "draft"
									: thread.status
							}
						/>
						<div className="min-w-0 flex-1">
							<p className="text-xs text-bjork-text-soft">
								{thread.owner}/{thread.name}
							</p>
							<div className="flex flex-wrap items-center gap-1.5">
								{isPull ? (
									<Link
										to="/$owner/$name/pull/$id/{-$tab}"
										params={{
											owner: thread.owner,
											name: thread.name,
											id: String(thread.number),
										}}
										className="text-sm font-semibold text-bjork-text hover:text-bjork-accent"
									>
										{thread.title}
									</Link>
								) : (
									<Link
										to="/$owner/$name/issues/$id"
										params={{
											owner: thread.owner,
											name: thread.name,
											id: String(thread.number),
										}}
										className="text-sm font-semibold text-bjork-text hover:text-bjork-accent"
									>
										{thread.title}
									</Link>
								)}
								{thread.labels.map((label) => (
									<LabelChip key={label.id} {...label} />
								))}
							</div>
							<p className="mt-0.5 text-xs text-bjork-text-soft">
								#{thread.number} opened <RelativeTime date={thread.createdAt} />{" "}
								by {thread.author}
							</p>
						</div>
					</li>
				);
			})}
		</ul>
	);
}

function UserResults({
	users,
	query,
}: {
	users: Awaited<ReturnType<typeof searchUsers>>;
	query: string;
}) {
	if (users.length === 0) {
		return <EmptyState bare message={`No people match “${query}”.`} />;
	}
	return (
		<ul className="divide-y divide-bjork-border-muted">
			{users.map((person) => (
				<li key={person.id}>
					<Link
						to="/$owner"
						params={{ owner: person.username }}
						className="flex min-h-12 items-center gap-3 px-4 py-2 transition-[background-color] duration-150 hover:bg-bjork-surface-hover"
					>
						<Avatar size="sm">
							{person.image && <AvatarImage src={person.image} alt="" />}
							<AvatarFallback className="text-[11px]">
								{getInitials(person.name)}
							</AvatarFallback>
						</Avatar>
						<span className="truncate text-sm font-semibold text-bjork-text">
							{person.name}
						</span>
						<span className="truncate text-sm text-bjork-text-soft">
							@{person.username}
						</span>
					</Link>
				</li>
			))}
		</ul>
	);
}
