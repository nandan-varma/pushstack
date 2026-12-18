import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { lazy, Suspense } from "react";
import { PageHeader } from "@/components/PageHeader";
import { RelativeTime } from "@/components/RelativeTime";
import { BackLink } from "@/components/ui/back-link";
import { Skeleton } from "@/components/ui/skeleton";
import {
	repositoryWikiHistoryQueryOptions,
	repositoryWikiRevisionQueryOptions,
} from "@/lib/query-options";

const MarkdownRenderer = lazy(() => import("@/components/MarkdownRenderer"));

/** GitHub titles a page from its file name: `Second-Page.md` is "Second Page". */
export function wikiPageTitle(name: string): string {
	return name.replace(/-/g, " ");
}

/** `/wiki/{page}/_history`: the page's revisions, newest first. */
export function WikiHistory({
	owner,
	name,
	repoId,
	page,
}: {
	owner: string;
	name: string;
	repoId: number;
	page: string;
}) {
	const { data } = useQuery(repositoryWikiHistoryQueryOptions(repoId, page));
	return (
		<div className="space-y-6">
			<BackLink
				to="/$owner/$name/wiki/$page"
				params={{ owner, name, page }}
				label={wikiPageTitle(page)}
			/>
			<PageHeader title={`History of ${wikiPageTitle(page)}`} />
			{!data ? (
				<Skeleton className="h-48" />
			) : data.commits.length === 0 ? (
				<p className="text-sm text-bjork-text-muted">
					This page has no revisions yet.
				</p>
			) : (
				<ol className="divide-y divide-bjork-border-muted rounded-lg border border-bjork-border">
					{data.commits.map((commit) => (
						<li
							key={commit.sha}
							className="flex items-baseline justify-between gap-4 px-4 py-2 text-sm"
						>
							<div className="min-w-0">
								<Link
									to="/$owner/$name/wiki/$page/$action"
									params={{ owner, name, page, action: commit.sha }}
									className="block truncate font-medium text-bjork-text hover:underline"
								>
									{commit.message.split("\n")[0]}
								</Link>
								<span className="text-bjork-text-muted">
									{commit.authorName} · <RelativeTime date={commit.createdAt} />
								</span>
							</div>
							<code className="shrink-0 text-xs text-bjork-text-soft">
								{commit.sha.slice(0, 7)}
							</code>
						</li>
					))}
				</ol>
			)}
		</div>
	);
}

/** `/wiki/{page}/{sha}`: the page as that revision left it, read-only. */
export function WikiRevision({
	owner,
	name,
	repoId,
	page,
	sha,
}: {
	owner: string;
	name: string;
	repoId: number;
	page: string;
	sha: string;
}) {
	const { data } = useQuery(
		repositoryWikiRevisionQueryOptions(repoId, page, sha),
	);
	if (!data) return <Skeleton className="h-96" />;
	return (
		<div className="space-y-6">
			<BackLink
				to="/$owner/$name/wiki/$page/$action"
				params={{ owner, name, page, action: "_history" }}
				label="History"
			/>
			<PageHeader
				title={wikiPageTitle(data.name)}
				description={
					<>
						Revision <code>{sha.slice(0, 7)}</code> by{" "}
						{data.revision.authorName},{" "}
						<RelativeTime date={data.revision.createdAt} />
					</>
				}
			/>
			{data.tooLarge || data.content === null ? (
				<p className="rounded-lg border border-bjork-border bg-bjork-surface p-4 text-sm text-bjork-text-muted">
					This revision is too large to display. Clone the wiki to read it.
				</p>
			) : (
				<Suspense fallback={<Skeleton className="h-64" />}>
					<MarkdownRenderer
						content={data.content}
						repoId={repoId}
						filePath={`${data.name}.md`}
						linkBase={`/${owner}/${name}/wiki`}
					/>
				</Suspense>
			)}
		</div>
	);
}
