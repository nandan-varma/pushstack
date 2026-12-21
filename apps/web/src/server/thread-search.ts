/**
 * GitHub's issue/pull-request query syntax as a thread-store filter.
 *
 * The parsing lives in `#/lib/search-query` (pure, database-independent);
 * this module maps its typed result onto `listThreads`'s filter and sort,
 * shared by the `getIssues` and `getPullRequests` lists and by issue search
 * (REST `/search/issues` and the web search). Plain server-only helpers, not
 * server functions.
 */
import { eq } from "drizzle-orm";
import { db } from "#/db";
import { user } from "#/db/schema";
import { UnservedQuery } from "#/lib/repository-search-query";
import {
	parseSearchQuery,
	type SearchQuery,
	type SearchSort,
	splitScopeQualifiers,
	unservedQualifier,
} from "#/lib/search-query";
import { threadScope } from "./search-scope";
import {
	listThreads,
	type Thread,
	type ThreadFilter,
	type ThreadSort,
} from "./thread-store";

/** `@me` becomes the viewer; a signed-out `@me` names no one (matches nothing). */
function resolveMe(values: string[], viewer?: string | null): string[] {
	return values.map((value) =>
		value.toLowerCase() === "@me" ? (viewer ?? "") : value,
	);
}

export function searchFilter(
	search: SearchQuery,
	/** Who `@me` means; without one it matches nothing. */
	viewerUsername?: string | null,
): Omit<ThreadFilter, "repoId" | "kind" | "state"> {
	return {
		terms: search.terms,
		authors: search.authors,
		mentions: search.mentions,
		labels: search.labels,
		noLabel: search.noLabel,
		reviewRequested: resolveMe(search.reviewRequested, viewerUsername),
		reviewedBy: resolveMe(search.reviewedBy, viewerUsername),
		milestones: search.milestones,
		noMilestone: search.noMilestone,
		draft: search.draft,
		assignees: [...(search.noAssignee ? ["none"] : []), ...search.assignees],
	};
}

/**
 * The list order for a `sort:` value. Comment-count sorts break ties newest
 * first either way, so a page is deterministic even when counts coincide.
 */
export function searchSort(sort: SearchSort): ThreadSort {
	switch (sort) {
		case "created-asc":
			return { by: "created", direction: "asc" };
		case "updated-desc":
			return { by: "updated", direction: "desc" };
		case "updated-asc":
			return { by: "updated", direction: "asc" };
		case "comments-desc":
			return { by: "comments", direction: "desc" };
		case "comments-asc":
			return { by: "comments", direction: "asc", tiebreak: "desc" };
		default:
			return { by: "created", direction: "desc" };
	}
}

/**
 * Issues and pull requests across the repositories `viewerId` can read, for
 * a query in GitHub's issue search syntax. A qualifier the search does not
 * serve throws `UnservedQuery`, never a silently wider or empty answer.
 */
export async function searchThreads(
	q: string,
	viewerId: string | null,
	page: { limit: number; offset: number; sort?: ThreadSort },
): Promise<{ threads: Thread[]; total: number }> {
	const scope = splitScopeQualifiers(q);
	if (scope.repos.length > 1 || scope.owners.length > 1) {
		throw new UnservedQuery("Only one repo: and one user: qualifier is served");
	}
	const unserved = unservedQualifier(scope.rest);
	if (unserved) {
		throw new UnservedQuery(`The search qualifier ${unserved} is not served`);
	}
	const query = parseSearchQuery(scope.rest);
	// GitHub's issue search serves neither discussions nor `is:discussion`.
	if (query.matchesNothing || query.type === "discussion") {
		return { threads: [], total: 0 };
	}
	const [viewerRow] = viewerId
		? await db
				.select({ username: user.username })
				.from(user)
				.where(eq(user.id, viewerId))
		: [];
	return listThreads(
		{
			repoScope: threadScope(viewerId, scope),
			kind:
				query.type === "pr"
					? "pull_request"
					: query.type === "issue"
						? "issue"
						: undefined,
			state:
				query.status === "open"
					? "open"
					: query.status === "closed" || query.status === "merged"
						? "closed"
						: undefined,
			merged: query.status === "merged" ? true : undefined,
			...searchFilter(query, viewerRow?.username),
		},
		{
			limit: page.limit,
			offset: page.offset,
			sort: page.sort ?? searchSort(query.sort),
		},
	);
}
