import {
	type DataTag,
	infiniteQueryOptions,
	keepPreviousData,
	type QueryClient,
	type QueryKey,
	queryOptions,
} from "@tanstack/react-query";
import { MAX_LIST_SKIP, THREAD_PAGE_SIZE } from "#/lib/limits";
import { getSession } from "@/lib/auth-session";
import { perfTime } from "@/lib/perf-log";
import { getAssignableUsers, getAssignedThreads } from "@/server/assignees";
import { getAuthProviders, getSignInMethods } from "@/server/auth-providers";
import { getBranchProtectionRules } from "@/server/branch-protection-settings";
import { getComments } from "@/server/comments";
import { getCommitChecks, getCommitRollups } from "@/server/commit-checks";
import { getCommitComments } from "@/server/commit-comments";
import {
	getDiscussionByNumber,
	getDiscussionCategories,
	getDiscussionComments,
	getDiscussions,
} from "@/server/discussions";
import {
	getBlame,
	getBranchDiff,
	getBranches,
	getCommit,
	getCommitDiff,
	getCommits,
	getComparison,
	getFile,
	getFileHistory,
	getFilePaths,
	getLastCommits,
	getTags,
	getTreeEntries,
	getTreePageData,
} from "@/server/files";
import { listProfileConnections } from "@/server/follows";
import { getGistIndex, getGistPage } from "@/server/gists";
import {
	getIssueByNumber,
	getIssues,
	getThreadReferences,
} from "@/server/issues";
import { getLabels } from "@/server/labels";
import {
	getMilestoneByNumber,
	getMilestones,
	getMilestoneThreads,
} from "@/server/milestones";
import {
	getNotifications,
	getThreadSubscription,
	getUnreadNotificationCount,
} from "@/server/notifications";
import { getAuthorizedApps, getOAuthApps } from "@/server/oauth-apps";
import {
	getRepositoryProjects,
	getUserProject,
	getUserProjects,
	searchUserProjectAddableItems,
} from "@/server/projects";
import {
	getPullRequestByNumber,
	getPullRequestCommits,
	getPullRequests,
} from "@/server/pull-requests";
import { getThreadReactions } from "@/server/reactions";
import { getBranchList, getTagList } from "@/server/refs";
import { getReleaseByTagName, getReleases } from "@/server/releases";
import {
	getCollaborators,
	getRepositoryByName,
	getRepositoryForks,
	getUserRepositories,
} from "@/server/repositories";
import { getRepositoryTemplates } from "@/server/repository-templates";
import { getFileOwners, getReviewerCandidates } from "@/server/review-requests";
import {
	getMyPendingReview,
	getPullRequestReviewThreads,
} from "@/server/reviews";
import {
	getUserActivity,
	searchIssues,
	searchRepositories,
	searchUsers,
} from "@/server/search";
import { getTimeline } from "@/server/timeline";
import { listTokens } from "@/server/tokens";
import { getUserProfile } from "@/server/users";
import { listRepoWebhookDeliveries, listRepoWebhooks } from "@/server/webhooks";
import {
	getWiki,
	getWikiHistory,
	getWikiPage,
	getWikiRevision,
} from "@/server/wiki";

export const queryKeys = {
	assignedThreads: ["threads", "assigned", "self"] as const,
	authSession: ["auth", "session"] as const,
	authProviders: ["auth", "providers"] as const,
	passkeys: ["auth", "passkeys"] as const,
	authAccounts: ["auth", "accounts"] as const,
	accessTokens: ["auth", "access-tokens"] as const,
	oauthApps: ["auth", "oauth-apps"] as const,
	authorizedApps: ["auth", "authorized-apps"] as const,
	authSessions: ["auth", "sessions"] as const,
	userRepositories: (userId?: string) =>
		["repositories", "user", userId ?? "self"] as const,
	repositoriesRoot: ["repositories"] as const,
	repositoryByName: (owner: string, name: string) =>
		["repositories", "by-name", owner, name] as const,
	userActivity: (userId: string | undefined, limit: number) =>
		["activity", "user", userId ?? "self", limit] as const,
	userProfile: (username: string) => ["users", "profile", username] as const,
	gistIndex: ["gists", "index"] as const,
	/** Every gist query: a star, comment or fork invalidates this one root. */
	gistsRoot: ["gists"] as const,
	gistPage: (owner: string, id: string, revision: string) =>
		["gists", "page", owner, id, revision] as const,
	searchRepositories: (query: string) =>
		["search", "repositories", query] as const,
	searchUsers: (query: string) => ["search", "users", query] as const,
	searchIssues: (kind: "issue" | "pr", query: string) =>
		["search", "issues", kind, query] as const,
	repoTemplates: (repoId: number) =>
		["repos", repoId, "files", "templates"] as const,
	repoBranches: (repoId: number) => ["repos", repoId, "branches"] as const,
	repoBranchList: (repoId: number, page: number, query: string) =>
		["repos", repoId, "branches", "list", page, query] as const,
	repoTags: (repoId: number) => ["repos", repoId, "tags"] as const,
	repoTagList: (repoId: number, page: number) =>
		["repos", repoId, "tags", "list", page] as const,
	/** Every timeline in a repo: a mention, merge or close can touch several. */
	timelineRoot: (repoId: number) => ["repos", repoId, "timeline"] as const,
	timeline: (repoId: number, number: number) =>
		["repos", repoId, "timeline", number] as const,
	threadReactions: (repoId: number, number: number) =>
		["repos", repoId, "reactions", number] as const,
	threadSubscription: (repoId: number, number: number) =>
		["repos", repoId, "subscription", number] as const,
	/** The inbox lists and the unread badge: every notification read. */
	notificationsRoot: ["notifications"] as const,
	notifications: (filter: {
		all: boolean;
		participating: boolean;
		page: number;
	}) =>
		[
			"notifications",
			"list",
			filter.all,
			filter.participating,
			filter.page,
		] as const,
	unreadNotificationCount: ["notifications", "unread-count"] as const,
	/**
	 * Everything a write to a branch's content can change: file views, tree
	 * pages, last commits and file history. An upload or a merge invalidates
	 * this one root, so every key read from a branch's tree must sit under it.
	 */
	repoFilesRoot: (repoId: number) => ["repos", repoId, "files"] as const,
	repoTreeEntries: (repoId: number, branchName: string, path = "") =>
		["repos", repoId, "tree-entries", branchName, path] as const,
	repoTreePage: (repoId: number, branchName: string, path = "") =>
		["repos", repoId, "files", "tree-page", branchName, path] as const,
	repoFile: (repoId: number, branchName: string, path: string) =>
		["repos", repoId, "files", "content", branchName, path] as const,
	repoCommitsRoot: (repoId: number) => ["repos", repoId, "commits"] as const,
	repoCommits: (repoId: number, branchName: string, limit = 50, skip = 0) =>
		["repos", repoId, "commits", branchName, limit, skip] as const,
	repoFilePaths: (repoId: number, rev: string) =>
		["repos", repoId, "files", "paths", rev] as const,
	repoCommit: (repoId: number, rev: string) =>
		["repos", repoId, "commit", rev] as const,
	/** Everything CI reported for one commit, and the rollups of lists of commits. */
	commitChecks: (repoId: number, rev: string) =>
		["repos", repoId, "checks", "commit", rev] as const,
	commitRollups: (repoId: number, shas: string[]) =>
		["repos", repoId, "checks", "rollups", ...shas] as const,
	commitComments: (repoId: number, sha: string) =>
		["repos", repoId, "commit-comments", sha] as const,
	repoCommitDiff: (repoId: number, commitSha: string) =>
		["repos", repoId, "commit-diff", commitSha] as const,
	repoLastCommits: (repoId: number, branchName: string, path = "") =>
		["repos", repoId, "files", "last-commits", branchName, path] as const,
	repoFileHistory: (
		repoId: number,
		branchName: string,
		path: string,
		limit = 30,
		depth: "banner" | "full" = "full",
	) =>
		[
			"repos",
			repoId,
			"files",
			"file-history",
			branchName,
			path,
			limit,
			depth,
		] as const,
	repoBlame: (repoId: number, branchName: string, path: string) =>
		["repos", repoId, "files", "blame", branchName, path] as const,
	repoFileOwners: (repoId: number, branchName: string, path: string) =>
		["repos", repoId, "files", "owners", branchName, path] as const,
	repoReviewers: (repoId: number) => ["repos", repoId, "reviewers"] as const,
	repoAssignable: (repoId: number) =>
		["repos", repoId, "assignable-users"] as const,
	repoLabels: (repoId: number) => ["repos", repoId, "labels"] as const,
	repoReleasesRoot: (repoId: number) => ["repos", repoId, "releases"] as const,
	repoReleases: (repoId: number, page: number) =>
		["repos", repoId, "releases", "list", page] as const,
	repoRelease: (repoId: number, tag: string) =>
		["repos", repoId, "releases", "tag", tag] as const,
	repoWiki: (repoId: number) => ["repos", repoId, "wiki"] as const,
	repoWikiPage: (repoId: number, page: string) =>
		["repos", repoId, "wiki", "page", page] as const,
	repoWikiHistory: (repoId: number, page: string) =>
		["repos", repoId, "wiki", "page", page, "history"] as const,
	repoWikiRevision: (repoId: number, page: string, sha: string) =>
		["repos", repoId, "wiki", "page", page, "revision", sha] as const,
	repoMilestones: (repoId: number) => ["repos", repoId, "milestones"] as const,
	repoMilestoneList: (repoId: number, state: string) =>
		["repos", repoId, "milestones", "list", state] as const,
	repoMilestone: (repoId: number, number: number) =>
		["repos", repoId, "milestones", number] as const,
	repoMilestoneThreads: (repoId: number, number: number, state: string) =>
		["repos", repoId, "milestones", number, "threads", state] as const,
	userProjectsRoot: (login: string) => ["projects", "user", login] as const,
	userProjects: (login: string, page: number) =>
		["projects", "user", login, "list", page] as const,
	userProjectRoot: (login: string, number: number) =>
		["projects", "user", login, "detail", number] as const,
	projectAddableItems: (login: string, number: number, query: string) =>
		["projects", "user", login, "detail", number, "addable", query] as const,
	repoProjects: (repoId: number, page: number) =>
		["repos", repoId, "projects", page] as const,
	userProject: (
		login: string,
		number: number,
		filter: { q: string; page: number; sort?: string; dir?: "asc" | "desc" },
	) =>
		[
			"projects",
			"user",
			login,
			"detail",
			number,
			filter.q,
			filter.page,
			filter.sort,
			filter.dir,
		] as const,
	repoIssuesRoot: (repoId: number) => ["repos", repoId, "issues"] as const,
	repoDiscussionsRoot: (repoId: number) =>
		["repos", repoId, "discussions"] as const,
	repoDiscussions: (repoId: number, category: string) =>
		["repos", repoId, "discussions", category] as const,
	repoDiscussionCategories: (repoId: number) =>
		["repos", repoId, "discussion-categories"] as const,
	repoThreadReferences: (repoId: number, numbers: number[]) =>
		["repos", repoId, "thread-references", numbers] as const,
	/**
	 * Two key families live under `["repos", …]`: the list and detail reads
	 * addressed by `repoId`, and the URL-addressed single-resource reads keyed by
	 * owner/name (below), because that is what their routes and server functions
	 * take. A mutation has to invalidate the entry it changed — a `repoId`
	 * prefix does not reach an owner/name entry — which is why each mutation
	 * invalidates its own detail key as well as the list root.
	 */
	issueByNumber: (owner: string, name: string, number: number) =>
		["repos", owner, name, "issues", number] as const,
	issueComments: (issueId: number) => ["issues", issueId, "comments"] as const,
	discussionByNumber: (owner: string, name: string, number: number) =>
		["repos", owner, name, "discussions", number] as const,
	discussionComments: (discussionId: number) =>
		["discussions", discussionId, "comments"] as const,
	pullRequestsRoot: (repoId: number) =>
		["repos", repoId, "pull-requests"] as const,
	pullRequestByNumber: (owner: string, name: string, number: number) =>
		["repos", owner, name, "pull-requests", number] as const,
	pullRequestComments: (prId: number) =>
		["pull-requests", prId, "comments"] as const,
	pullRequestCommits: (prId: number) =>
		["pull-requests", prId, "commits"] as const,
	comparison: (
		repoId: number,
		base: string,
		head: string,
		separator: "..." | ".." = "...",
	) => ["repos", repoId, "compare", base, head, separator] as const,
	pullRequestDiff: (
		repoId: number,
		sourceBranch: string,
		targetBranch: string,
	) =>
		["repos", repoId, "pull-request-diff", sourceBranch, targetBranch] as const,
	repoCollaborators: (repoId: number) =>
		["repos", repoId, "collaborators"] as const,
	repoBranchProtection: (repoId: number) =>
		["repos", repoId, "branch-protection"] as const,
	repoWebhooks: (repoId: number) => ["repos", repoId, "webhooks"] as const,
	repoWebhookDeliveries: (repoId: number, hookId: number) =>
		["repos", repoId, "webhooks", hookId, "deliveries"] as const,
	repoForks: (repoId: number) => ["repos", repoId, "forks"] as const,
	pullRequestReviewThreads: (prId: number) =>
		["pull-requests", prId, "review-threads"] as const,
	pullRequestPendingReview: (prId: number) =>
		["pull-requests", prId, "pending-review"] as const,
	repoIssueSearch: (repoId: number, query: string) =>
		["repos", repoId, "issues", "search", query] as const,
	pullRequestSearch: (repoId: number, query: string) =>
		["repos", repoId, "pull-requests", "search", query] as const,
} as const;

const SESSION_STALE_TIME = 60_000;
const DEFAULT_STALE_TIME = 2 * 60_000;
const LONG_LIVED_STALE_TIME = 10 * 60_000;
// Longer than LONG_LIVED_STALE_TIME: the default gcTime (5min) would collect an
// unobserved entry before it ever went stale, forcing a pointless refetch.
const LONG_LIVED_GC_TIME = 30 * 60_000;
// Commits and their diffs are addressed by SHA — content-addressed and immutable,
// so once fetched they never need a background refetch.
const IMMUTABLE_STALE_TIME = Number.POSITIVE_INFINITY;
const IMMUTABLE_GC_TIME = 60 * 60_000;

export function authSessionQueryOptions() {
	return queryOptions({
		queryKey: queryKeys.authSession,
		queryFn: () => getSession(),
		staleTime: SESSION_STALE_TIME,
		gcTime: 30 * 60_000,
	});
}

export function authProvidersQueryOptions() {
	return queryOptions({
		queryKey: queryKeys.authProviders,
		queryFn: () => getAuthProviders(),
		staleTime: Number.POSITIVE_INFINITY,
	});
}

/** The signed-in user's sign-in methods (`credential` is a password). */
export function authAccountsQueryOptions() {
	return queryOptions({
		queryKey: queryKeys.authAccounts,
		queryFn: () => getSignInMethods(),
	});
}

export function passkeysQueryOptions() {
	return queryOptions({
		queryKey: queryKeys.passkeys,
		queryFn: async () => {
			const { authClient } = await import("@/lib/auth-client");
			const { data, error } = await authClient.passkey.listUserPasskeys();
			if (error) throw new Error(error.message || "Could not load passkeys");
			return data;
		},
	});
}

export function accessTokensQueryOptions() {
	return queryOptions({
		queryKey: queryKeys.accessTokens,
		queryFn: () => listTokens(),
		staleTime: DEFAULT_STALE_TIME,
	});
}

export function oauthAppsQueryOptions() {
	return queryOptions({
		queryKey: queryKeys.oauthApps,
		queryFn: () => getOAuthApps(),
		staleTime: DEFAULT_STALE_TIME,
	});
}

export function authorizedAppsQueryOptions() {
	return queryOptions({
		queryKey: queryKeys.authorizedApps,
		queryFn: () => getAuthorizedApps(),
		staleTime: DEFAULT_STALE_TIME,
	});
}

export function authSessionsQueryOptions() {
	return queryOptions({
		queryKey: queryKeys.authSessions,
		queryFn: async () => {
			const { authClient } = await import("@/lib/auth-client");
			const { data, error } = await authClient.listSessions();
			if (error) throw new Error(error.message ?? "Failed to list sessions");
			return data;
		},
		staleTime: DEFAULT_STALE_TIME,
	});
}

export function userRepositoriesQueryOptions(userId?: string) {
	return queryOptions({
		queryKey: queryKeys.userRepositories(userId),
		queryFn: () => getUserRepositories({ data: userId ? { userId } : {} }),
		staleTime: DEFAULT_STALE_TIME,
	});
}

export function userActivityQueryOptions({
	userId,
	limit = 20,
}: {
	userId?: string;
	limit?: number;
}) {
	return queryOptions({
		queryKey: queryKeys.userActivity(userId, limit),
		queryFn: () =>
			getUserActivity({ data: { ...(userId ? { userId } : {}), limit } }),
		staleTime: DEFAULT_STALE_TIME,
	});
}

export function profileConnectionsQueryOptions(
	username: string,
	kind: "followers" | "following",
) {
	return queryOptions({
		queryKey: [...queryKeys.userProfile(username), kind] as const,
		queryFn: () => listProfileConnections({ data: { username, kind } }),
		staleTime: DEFAULT_STALE_TIME,
	});
}

export function userProfileQueryOptions(username: string) {
	return queryOptions({
		queryKey: queryKeys.userProfile(username),
		queryFn: () =>
			perfTime(`query userProfile ${username}`, () =>
				getUserProfile({ data: { username } }),
			),
		staleTime: DEFAULT_STALE_TIME,
	});
}

// Search-as-you-navigate results are keyed by the exact query string; a short
// staleTime keeps back/forward between result pages instant without holding
// stale hits for long.
const SEARCH_STALE_TIME = 60_000;

export function searchRepositoriesQueryOptions(query: string) {
	return queryOptions({
		queryKey: queryKeys.searchRepositories(query),
		queryFn: () =>
			perfTime(`query searchRepositories "${query}"`, () =>
				searchRepositories({ data: { query } }),
			),
		staleTime: SEARCH_STALE_TIME,
	});
}

export function searchUsersQueryOptions(query: string) {
	return queryOptions({
		queryKey: queryKeys.searchUsers(query),
		queryFn: () =>
			perfTime(`query searchUsers "${query}"`, () =>
				searchUsers({ data: { query } }),
			),
		staleTime: SEARCH_STALE_TIME,
	});
}

/** Issues or pull requests matching `query`, as GitHub's search tabs narrow with `is:`. */
export function searchIssuesQueryOptions(kind: "issue" | "pr", query: string) {
	return queryOptions({
		queryKey: queryKeys.searchIssues(kind, query),
		queryFn: () =>
			perfTime(`query searchIssues ${kind} "${query}"`, () =>
				searchIssues({ data: { query, kind } }),
			),
		staleTime: SEARCH_STALE_TIME,
	});
}

export function repositoryByNameQueryOptions({
	owner,
	name,
}: {
	owner: string;
	name: string;
}) {
	return queryOptions({
		queryKey: queryKeys.repositoryByName(owner, name),
		queryFn: () =>
			perfTime(`query repositoryByName ${owner}/${name}`, () =>
				getRepositoryByName({ data: { owner, name } }),
			),
		staleTime: DEFAULT_STALE_TIME,
	});
}

export function repositoryTemplatesQueryOptions(repoId: number) {
	return queryOptions({
		queryKey: queryKeys.repoTemplates(repoId),
		queryFn: () => getRepositoryTemplates({ data: { repoId } }),
		staleTime: DEFAULT_STALE_TIME,
	});
}

export function repositoryBranchesQueryOptions(repoId: number) {
	return queryOptions({
		queryKey: queryKeys.repoBranches(repoId),
		queryFn: () =>
			perfTime(`query branches repo=${repoId}`, () =>
				getBranches({ data: { repoId } }),
			),
		staleTime: LONG_LIVED_STALE_TIME,
		gcTime: LONG_LIVED_GC_TIME,
	});
}

export function repositoryTagsQueryOptions(repoId: number) {
	return queryOptions({
		queryKey: queryKeys.repoTags(repoId),
		queryFn: () =>
			perfTime(`query tags repo=${repoId}`, () =>
				getTags({ data: { repoId } }),
			),
		staleTime: DEFAULT_STALE_TIME,
	});
}

/** Every file path at `rev`, for the file finder; a full sha never changes. */
export function repositoryFilePathsQueryOptions(repoId: number, rev: string) {
	const immutable = /^[0-9a-f]{40}$/i.test(rev);
	return queryOptions({
		queryKey: queryKeys.repoFilePaths(repoId, rev),
		queryFn: () => getFilePaths({ data: { repoId, rev } }),
		staleTime: immutable ? IMMUTABLE_STALE_TIME : LONG_LIVED_STALE_TIME,
		gcTime: immutable ? IMMUTABLE_GC_TIME : LONG_LIVED_GC_TIME,
	});
}

/** One page of the branches page; under `repoBranches`, so a branch change refreshes it. */
export function repositoryBranchListQueryOptions(
	repoId: number,
	page: number,
	query: string,
) {
	return queryOptions({
		queryKey: queryKeys.repoBranchList(repoId, page, query),
		queryFn: () => getBranchList({ data: { repoId, page, query } }),
		staleTime: DEFAULT_STALE_TIME,
		placeholderData: keepPreviousData,
	});
}

/** One page of the tags page; under `repoTags`. */
export function repositoryTagListQueryOptions(repoId: number, page: number) {
	return queryOptions({
		queryKey: queryKeys.repoTagList(repoId, page),
		queryFn: () => getTagList({ data: { repoId, page } }),
		staleTime: DEFAULT_STALE_TIME,
		placeholderData: keepPreviousData,
	});
}

/**
 * A thread's comments or timeline events, one `THREAD_PAGE_SIZE` page at a time
 * (oldest first): a thread can outgrow what one response may carry. A short
 * page is the last one.
 */
function threadPagesQueryOptions<T>(
	queryKey: readonly unknown[],
	fetchPage: (skip: number) => Promise<T[]>,
) {
	return infiniteQueryOptions({
		queryKey,
		queryFn: ({ pageParam }) => fetchPage(pageParam),
		initialPageParam: 0,
		getNextPageParam: (lastPage, pages) => {
			const next = pages.length * THREAD_PAGE_SIZE;
			return lastPage.length < THREAD_PAGE_SIZE || next > MAX_LIST_SKIP
				? undefined
				: next;
		},
		staleTime: DEFAULT_STALE_TIME,
	});
}

/**
 * The comments the viewer posted in this session, kept apart from the paged
 * query: later pages may still be unloaded, and refetching every page after
 * each post would cost a request per page. They render as a tail after the
 * thread (GitHub shows your new comment at the bottom), and drop out of it once
 * the paged query has loaded them.
 */
export function postedCommentsQueryOptions<C>(commentsKey: readonly unknown[]) {
	return queryOptions({
		queryKey: ["posted-comments", ...commentsKey] as const,
		queryFn: (): C[] => [],
		staleTime: Number.POSITIVE_INFINITY,
	});
}

export function addPostedComment<C>(
	queryClient: QueryClient,
	commentsKey: readonly unknown[],
	comment: C,
) {
	const { queryKey } = postedCommentsQueryOptions<C>(commentsKey);
	queryClient.setQueryData<C[]>(queryKey, (posted = []) => [
		...posted,
		comment,
	]);
	return queryClient.invalidateQueries({
		queryKey: commentsKey,
		refetchType: "none",
	});
}

export function timelineQueryOptions(repoId: number, number: number) {
	return threadPagesQueryOptions(queryKeys.timeline(repoId, number), (skip) =>
		getTimeline({ data: { repoId, number, skip } }),
	);
}

/**
 * One authoritative request for the three Git values the directory screen
 * renders together. This shares a cold R2 Git context rather than asking
 * independent server functions to rediscover refs and packs in parallel.
 */
export function repositoryTreePageQueryOptions({
	repoId,
	branchName,
	path = "",
}: {
	repoId: number;
	branchName: string;
	path?: string;
}) {
	return queryOptions({
		queryKey: queryKeys.repoTreePage(repoId, branchName, path),
		queryFn: () =>
			perfTime(
				`query tree page repo=${repoId} ${branchName}:${path || "/"}`,
				() => getTreePageData({ data: { repoId, branchName, path } }),
			),
		staleTime: DEFAULT_STALE_TIME,
	});
}

/** A directory's entries alone, for expanding the file tree. */
export function repositoryTreeEntriesQueryOptions({
	repoId,
	branchName,
	path = "",
}: {
	repoId: number;
	branchName: string;
	path?: string;
}) {
	return queryOptions({
		queryKey: queryKeys.repoTreeEntries(repoId, branchName, path),
		queryFn: () => getTreeEntries({ data: { repoId, branchName, path } }),
		staleTime: DEFAULT_STALE_TIME,
	});
}

/**
 * A tree page's response already holds the directory's entries, the branch
 * list and the tip commit. Store them under the file tree's, the ref counts'
 * and the latest-commit queries so the browser does not fetch them again; an
 * entry at least as fresh as the page is left alone.
 */
export function seedFromTreePage(
	queryClient: QueryClient,
	page: { repoId: number; branchName: string; path?: string },
) {
	const state = queryClient.getQueryState(
		repositoryTreePageQueryOptions(page).queryKey,
	);
	const data = state?.data;
	if (!state || !data) return;
	const updatedAt = state.dataUpdatedAt;
	seedIfStale(
		queryClient,
		repositoryTreeEntriesQueryOptions(page).queryKey,
		data.files,
		updatedAt,
	);
	seedIfStale(
		queryClient,
		repositoryBranchesQueryOptions(page.repoId).queryKey,
		data.branches,
		updatedAt,
	);
	if (data.latestCommit) {
		seedIfStale(
			queryClient,
			repositoryLatestCommitQueryOptions(page).queryKey,
			[data.latestCommit],
			updatedAt,
		);
	}
}

/** The first page of a branch's history starts with its tip: the latest-commit query's answer. */
export function seedFromFirstCommitPage(
	queryClient: QueryClient,
	page: { repoId: number; branchName: string; limit: number },
) {
	const state = queryClient.getQueryState(
		repositoryCommitsQueryOptions({ ...page, skip: 0 }).queryKey,
	);
	const tip = state?.data?.[0];
	if (!state || !tip) return;
	seedIfStale(
		queryClient,
		repositoryLatestCommitQueryOptions(page).queryKey,
		[tip],
		state.dataUpdatedAt,
	);
}

function seedIfStale<T>(
	queryClient: QueryClient,
	key: DataTag<QueryKey, T, Error>,
	data: T,
	updatedAt: number,
) {
	if ((queryClient.getQueryState(key)?.dataUpdatedAt ?? 0) >= updatedAt) return;
	queryClient.setQueryData(key, data, { updatedAt });
}

export function repositoryFileQueryOptions({
	repoId,
	branchName,
	path,
}: {
	repoId: number;
	branchName: string;
	path: string;
}) {
	return queryOptions({
		queryKey: queryKeys.repoFile(repoId, branchName, path),
		queryFn: () =>
			perfTime(`query file repo=${repoId} ${branchName}:${path}`, () =>
				getFile({ data: { repoId, branchName, path } }),
			),
		staleTime: DEFAULT_STALE_TIME,
	});
}

export function repositoryFileHistoryQueryOptions({
	repoId,
	branchName,
	path,
	limit = 30,
	depth = "full",
}: {
	repoId: number;
	branchName: string;
	path: string;
	limit?: number;
	/** "banner" for a latest-commit-only lookup (a shallower first walk). */
	depth?: "banner" | "full";
}) {
	return queryOptions({
		queryKey: queryKeys.repoFileHistory(repoId, branchName, path, limit, depth),
		queryFn: () =>
			perfTime(
				`query file history repo=${repoId} ${branchName}:${path} limit=${limit}`,
				() =>
					getFileHistory({
						data: { repoId, branchName, path, limit, depth },
					}),
			),
		staleTime: LONG_LIVED_STALE_TIME,
		gcTime: LONG_LIVED_GC_TIME,
	});
}

export function repositoryBlameQueryOptions({
	repoId,
	branchName,
	path,
}: {
	repoId: number;
	branchName: string;
	path: string;
}) {
	return queryOptions({
		queryKey: queryKeys.repoBlame(repoId, branchName, path),
		queryFn: () =>
			perfTime(`query blame repo=${repoId} ${branchName}:${path}`, () =>
				getBlame({ data: { repoId, branchName, path } }),
			),
		staleTime: LONG_LIVED_STALE_TIME,
		gcTime: LONG_LIVED_GC_TIME,
	});
}

export function repositoryCommitsQueryOptions({
	repoId,
	branchName,
	limit = 50,
	skip = 0,
}: {
	repoId: number;
	branchName: string;
	limit?: number;
	skip?: number;
}) {
	return queryOptions({
		queryKey: queryKeys.repoCommits(repoId, branchName, limit, skip),
		queryFn: () =>
			perfTime(
				`query commits repo=${repoId} ${branchName} limit=${limit}`,
				() => getCommits({ data: { repoId, branchName, limit, skip } }),
			),
		staleTime: LONG_LIVED_STALE_TIME,
		gcTime: LONG_LIVED_GC_TIME,
	});
}

/**
 * A branch's tip commit — one cache entry shared by CommitSummaryBar and the
 * branch-update banner's polling, so both always agree (the banner adds
 * `refetchInterval` to this same query).
 */
export function repositoryLatestCommitQueryOptions({
	repoId,
	branchName,
}: {
	repoId: number;
	branchName: string;
}) {
	return repositoryCommitsQueryOptions({ repoId, branchName, limit: 1 });
}

/**
 * A commit by branch, tag, `HEAD` or (abbreviated) sha. Only a full sha is
 * immutable; any other revision can move, so it refetches like other lists.
 */
export function repositoryCommitQueryOptions({
	repoId,
	rev,
}: {
	repoId: number;
	rev: string;
}) {
	const immutable = /^[0-9a-f]{40}$/i.test(rev);
	return queryOptions({
		queryKey: queryKeys.repoCommit(repoId, rev),
		queryFn: () => getCommit({ data: { repoId, rev } }),
		staleTime: immutable ? IMMUTABLE_STALE_TIME : DEFAULT_STALE_TIME,
		gcTime: immutable ? IMMUTABLE_GC_TIME : undefined,
	});
}

/** Statuses and check runs for a commit; refetches while any is pending. */
export function commitChecksQueryOptions(repoId: number, rev: string) {
	return queryOptions({
		queryKey: queryKeys.commitChecks(repoId, rev),
		queryFn: () => getCommitChecks({ data: { repoId, rev } }),
		staleTime: 30_000,
		refetchInterval: (query) =>
			query.state.data?.state === "pending" ? 15_000 : false,
	});
}

/** The rolled-up CI state of a list of commits (full shas), by sha. */
export function commitRollupsQueryOptions(repoId: number, shas: string[]) {
	return queryOptions({
		queryKey: queryKeys.commitRollups(repoId, shas),
		queryFn: () => getCommitRollups({ data: { repoId, shas } }),
		staleTime: 30_000,
		enabled: shas.length > 0,
	});
}

/** A commit's comments, oldest first, one `THREAD_PAGE_SIZE` page at a time. */
export function commitCommentsQueryOptions(repoId: number, sha: string) {
	return infiniteQueryOptions({
		queryKey: queryKeys.commitComments(repoId, sha),
		queryFn: ({ pageParam }) =>
			getCommitComments({ data: { repoId, sha, skip: pageParam } }),
		initialPageParam: 0,
		getNextPageParam: (lastPage, pages) => {
			const next = pages.length * THREAD_PAGE_SIZE;
			return lastPage.comments.length < THREAD_PAGE_SIZE || next > MAX_LIST_SKIP
				? undefined
				: next;
		},
		staleTime: DEFAULT_STALE_TIME,
	});
}

export function repositoryCommitDiffQueryOptions({
	repoId,
	commitSha,
}: {
	repoId: number;
	commitSha: string;
}) {
	return queryOptions({
		queryKey: queryKeys.repoCommitDiff(repoId, commitSha),
		queryFn: () => getCommitDiff({ data: { repoId, commitSha } }),
		staleTime: IMMUTABLE_STALE_TIME,
		gcTime: IMMUTABLE_GC_TIME,
	});
}

export function repositoryLastCommitsQueryOptions({
	repoId,
	branchName,
	path = "",
}: {
	repoId: number;
	branchName: string;
	path?: string;
}) {
	return queryOptions({
		queryKey: queryKeys.repoLastCommits(repoId, branchName, path),
		queryFn: () =>
			perfTime(
				`query lastCommits repo=${repoId} ${branchName}:${path || "/"}`,
				() => getLastCommits({ data: { repoId, branchName, path } }),
			),
		staleTime: LONG_LIVED_STALE_TIME,
		gcTime: LONG_LIVED_GC_TIME,
	});
}

export function repositoryThreadReferencesQueryOptions(
	repoId: number,
	numbers: number[],
) {
	return queryOptions({
		queryKey: queryKeys.repoThreadReferences(repoId, numbers),
		queryFn: () => getThreadReferences({ data: { repoId, numbers } }),
		enabled: repoId > 0 && numbers.length > 0,
		staleTime: DEFAULT_STALE_TIME,
	});
}

export function fileOwnersQueryOptions({
	repoId,
	branchName,
	path,
}: {
	repoId: number;
	branchName: string;
	path: string;
}) {
	return queryOptions({
		queryKey: queryKeys.repoFileOwners(repoId, branchName, path),
		queryFn: () => getFileOwners({ data: { repoId, branchName, path } }),
		staleTime: DEFAULT_STALE_TIME,
	});
}

export function reviewerCandidatesQueryOptions(repoId: number) {
	return queryOptions({
		queryKey: queryKeys.repoReviewers(repoId),
		queryFn: () => getReviewerCandidates({ data: { repoId } }),
		staleTime: DEFAULT_STALE_TIME,
	});
}

export function assignableUsersQueryOptions(repoId: number) {
	return queryOptions({
		queryKey: queryKeys.repoAssignable(repoId),
		queryFn: () => getAssignableUsers({ data: { repoId } }),
		staleTime: DEFAULT_STALE_TIME,
	});
}

export function repositoryReleasesQueryOptions(repoId: number, page: number) {
	return queryOptions({
		queryKey: queryKeys.repoReleases(repoId, page),
		queryFn: () => getReleases({ data: { repoId, page } }),
		staleTime: DEFAULT_STALE_TIME,
	});
}

export function repositoryReleaseQueryOptions(repoId: number, tag: string) {
	return queryOptions({
		queryKey: queryKeys.repoRelease(repoId, tag),
		queryFn: () => getReleaseByTagName({ data: { repoId, tag } }),
		staleTime: DEFAULT_STALE_TIME,
	});
}

export function repositoryWikiQueryOptions(repoId: number) {
	return queryOptions({
		queryKey: queryKeys.repoWiki(repoId),
		queryFn: () => getWiki({ data: { repoId } }),
		staleTime: DEFAULT_STALE_TIME,
	});
}

export function repositoryWikiPageQueryOptions(repoId: number, page: string) {
	return queryOptions({
		queryKey: queryKeys.repoWikiPage(repoId, page),
		queryFn: () => getWikiPage({ data: { repoId, page } }),
		staleTime: DEFAULT_STALE_TIME,
	});
}

export function repositoryWikiHistoryQueryOptions(
	repoId: number,
	page: string,
) {
	return queryOptions({
		queryKey: queryKeys.repoWikiHistory(repoId, page),
		queryFn: () => getWikiHistory({ data: { repoId, page } }),
		staleTime: DEFAULT_STALE_TIME,
	});
}

export function repositoryWikiRevisionQueryOptions(
	repoId: number,
	page: string,
	sha: string,
) {
	return queryOptions({
		queryKey: queryKeys.repoWikiRevision(repoId, page, sha),
		queryFn: () => getWikiRevision({ data: { repoId, page, sha } }),
		// A revision never changes.
		staleTime: Number.POSITIVE_INFINITY,
	});
}

export function repositoryLabelsQueryOptions(repoId: number) {
	return queryOptions({
		queryKey: queryKeys.repoLabels(repoId),
		queryFn: () => getLabels({ data: { repoId } }),
		staleTime: DEFAULT_STALE_TIME,
	});
}

export function repositoryMilestonesQueryOptions(
	repoId: number,
	state: "open" | "closed" | "all" = "open",
) {
	return queryOptions({
		queryKey: queryKeys.repoMilestoneList(repoId, state),
		queryFn: () => getMilestones({ data: { repoId, state } }),
		staleTime: DEFAULT_STALE_TIME,
	});
}

export function milestoneQueryOptions(repoId: number, number: number) {
	return queryOptions({
		queryKey: queryKeys.repoMilestone(repoId, number),
		queryFn: () => getMilestoneByNumber({ data: { repoId, number } }),
		staleTime: DEFAULT_STALE_TIME,
	});
}

export function milestoneThreadsQueryOptions(
	repoId: number,
	number: number,
	state: "open" | "closed",
) {
	return queryOptions({
		queryKey: queryKeys.repoMilestoneThreads(repoId, number, state),
		queryFn: () => getMilestoneThreads({ data: { repoId, number, state } }),
		staleTime: DEFAULT_STALE_TIME,
	});
}

export function userProjectsQueryOptions(page: number, login: string) {
	return queryOptions({
		queryKey: queryKeys.userProjects(login, page),
		queryFn: () => getUserProjects({ data: { login, page } }),
		staleTime: DEFAULT_STALE_TIME,
	});
}

export function userProjectQueryOptions(
	login: string,
	number: number,
	q: string,
	page: number,
	sort = "title",
	dir: "asc" | "desc" = "asc",
) {
	return queryOptions({
		queryKey: queryKeys.userProject(login, number, { q, page, sort, dir }),
		queryFn: () =>
			getUserProject({ data: { login, number, q, page, sort, dir } }),
		staleTime: DEFAULT_STALE_TIME,
	});
}

export function projectAddableItemsQueryOptions(
	login: string,
	number: number,
	query: string,
) {
	return queryOptions({
		queryKey: queryKeys.projectAddableItems(login, number, query),
		queryFn: () =>
			searchUserProjectAddableItems({ data: { login, number, query } }),
		staleTime: 0,
	});
}

/** Reaction rollups for a thread and all its comments: one request per page. */
export function threadReactionsQueryOptions(repoId: number, number: number) {
	return queryOptions({
		queryKey: queryKeys.threadReactions(repoId, number),
		queryFn: () => getThreadReactions({ data: { repoId, number } }),
		staleTime: DEFAULT_STALE_TIME,
	});
}

export function threadSubscriptionQueryOptions(repoId: number, number: number) {
	return queryOptions({
		queryKey: queryKeys.threadSubscription(repoId, number),
		queryFn: () => getThreadSubscription({ data: { repoId, number } }),
		staleTime: DEFAULT_STALE_TIME,
	});
}

export function notificationsQueryOptions(filter: {
	all: boolean;
	participating: boolean;
	page: number;
}) {
	return queryOptions({
		queryKey: queryKeys.notifications(filter),
		queryFn: () => getNotifications({ data: filter }),
		staleTime: DEFAULT_STALE_TIME,
	});
}

/**
 * The header badge: rechecked when the tab regains focus (once a minute at
 * most) and every five minutes while it stays visible; a hidden tab never
 * polls.
 */
export function unreadNotificationCountQueryOptions() {
	return queryOptions({
		queryKey: queryKeys.unreadNotificationCount,
		queryFn: () => getUnreadNotificationCount(),
		staleTime: 60_000,
		refetchOnWindowFocus: true,
		refetchInterval: 5 * 60_000,
	});
}

export function repositoryDiscussionsQueryOptions({
	repoId,
	category = "",
}: {
	repoId: number;
	category?: string;
}) {
	return queryOptions({
		queryKey: queryKeys.repoDiscussions(repoId, category),
		queryFn: () =>
			getDiscussions({
				data: { repoId, ...(category ? { category } : {}) },
			}),
		staleTime: DEFAULT_STALE_TIME,
	});
}

export function discussionCategoriesQueryOptions(repoId: number) {
	return queryOptions({
		queryKey: queryKeys.repoDiscussionCategories(repoId),
		queryFn: () => getDiscussionCategories({ data: { repoId } }),
		staleTime: DEFAULT_STALE_TIME,
	});
}

export function discussionByNumberQueryOptions({
	owner,
	name,
	number,
}: {
	owner: string;
	name: string;
	number: number;
}) {
	return queryOptions({
		queryKey: queryKeys.discussionByNumber(owner, name, number),
		queryFn: () => getDiscussionByNumber({ data: { owner, name, number } }),
		staleTime: DEFAULT_STALE_TIME,
	});
}

export function discussionCommentsQueryOptions(discussionId: number) {
	return threadPagesQueryOptions(
		queryKeys.discussionComments(discussionId),
		(skip) => getDiscussionComments({ data: { discussionId, skip } }),
	);
}

export function issueByNumberQueryOptions({
	owner,
	name,
	number,
}: {
	owner: string;
	name: string;
	number: number;
}) {
	return queryOptions({
		queryKey: queryKeys.issueByNumber(owner, name, number),
		queryFn: () => getIssueByNumber({ data: { owner, name, number } }),
		staleTime: DEFAULT_STALE_TIME,
	});
}

export function issueCommentsQueryOptions(issueId: number) {
	return threadPagesQueryOptions(queryKeys.issueComments(issueId), (skip) =>
		getComments({ data: { issueId, skip } }),
	);
}

export function pullRequestByNumberQueryOptions({
	owner,
	name,
	number,
}: {
	owner: string;
	name: string;
	number: number;
}) {
	return queryOptions({
		queryKey: queryKeys.pullRequestByNumber(owner, name, number),
		queryFn: () => getPullRequestByNumber({ data: { owner, name, number } }),
		staleTime: DEFAULT_STALE_TIME,
	});
}

export function pullRequestCommentsQueryOptions(prId: number) {
	return threadPagesQueryOptions(queryKeys.pullRequestComments(prId), (skip) =>
		getComments({ data: { pullRequestId: prId, skip } }),
	);
}

/** A PR's Commits tab; the head branch moves, so it follows the diff's freshness. */
export function pullRequestCommitsQueryOptions({
	prId,
	autoRefresh = false,
}: {
	prId: number;
	autoRefresh?: boolean;
}) {
	return queryOptions({
		queryKey: queryKeys.pullRequestCommits(prId),
		queryFn: () => getPullRequestCommits({ data: { prId } }),
		staleTime: autoRefresh ? DEFAULT_STALE_TIME : LONG_LIVED_STALE_TIME,
		gcTime: autoRefresh ? undefined : LONG_LIVED_GC_TIME,
		refetchOnWindowFocus: autoRefresh,
		refetchInterval: autoRefresh ? 20_000 : false,
	});
}

/**
 * A PR's diff is keyed by branch names, which move: loaded once by default;
 * `autoRefresh` (a per-repo setting) polls it so an open tab sees new pushes.
 */
export function pullRequestDiffQueryOptions({
	repoId,
	sourceBranch,
	targetBranch,
	autoRefresh = false,
}: {
	repoId: number;
	sourceBranch: string;
	targetBranch: string;
	autoRefresh?: boolean;
}) {
	return queryOptions({
		queryKey: queryKeys.pullRequestDiff(repoId, sourceBranch, targetBranch),
		queryFn: () =>
			getBranchDiff({ data: { repoId, sourceBranch, targetBranch } }),
		staleTime: autoRefresh ? DEFAULT_STALE_TIME : LONG_LIVED_STALE_TIME,
		gcTime: autoRefresh ? undefined : LONG_LIVED_GC_TIME,
		refetchOnWindowFocus: autoRefresh,
		refetchInterval: autoRefresh ? 20_000 : false,
	});
}

/** The compare page: refs move, so it's short-lived like the default. */
export function repositoryComparisonQueryOptions({
	repoId,
	base,
	head,
	separator = "...",
}: {
	repoId: number;
	base: string;
	head: string;
	separator?: "..." | "..";
}) {
	return queryOptions({
		queryKey: queryKeys.comparison(repoId, base, head, separator),
		queryFn: () => getComparison({ data: { repoId, base, head, separator } }),
		staleTime: DEFAULT_STALE_TIME,
	});
}

/** Settings → Branches: the repository's branch protection rules. */
export function repoBranchProtectionQueryOptions(repoId: number) {
	return queryOptions({
		queryKey: queryKeys.repoBranchProtection(repoId),
		queryFn: () => getBranchProtectionRules({ data: { repoId } }),
		staleTime: DEFAULT_STALE_TIME,
	});
}

export function repoWebhooksQueryOptions(repoId: number) {
	return queryOptions({
		queryKey: queryKeys.repoWebhooks(repoId),
		queryFn: () => listRepoWebhooks({ data: { repoId } }),
		staleTime: DEFAULT_STALE_TIME,
	});
}

export function repoWebhookDeliveriesQueryOptions(
	repoId: number,
	hookId: number,
) {
	return queryOptions({
		queryKey: queryKeys.repoWebhookDeliveries(repoId, hookId),
		queryFn: () =>
			listRepoWebhookDeliveries({ data: { repoId, hookId, perPage: 30 } }),
		staleTime: 0,
	});
}

export function repoCollaboratorsQueryOptions(repoId: number) {
	return queryOptions({
		queryKey: queryKeys.repoCollaborators(repoId),
		queryFn: () => getCollaborators({ data: { repoId } }),
		staleTime: DEFAULT_STALE_TIME,
	});
}

export function repoForksQueryOptions(repoId: number) {
	return queryOptions({
		queryKey: queryKeys.repoForks(repoId),
		queryFn: () => getRepositoryForks({ data: { repoId } }),
		staleTime: DEFAULT_STALE_TIME,
	});
}

export function pullRequestReviewThreadsQueryOptions(prId: number) {
	return queryOptions({
		queryKey: queryKeys.pullRequestReviewThreads(prId),
		queryFn: () => getPullRequestReviewThreads({ data: { prId } }),
		staleTime: DEFAULT_STALE_TIME,
	});
}

export function pullRequestPendingReviewQueryOptions(prId: number) {
	return queryOptions({
		queryKey: queryKeys.pullRequestPendingReview(prId),
		queryFn: () => getMyPendingReview({ data: { prId } }),
		staleTime: DEFAULT_STALE_TIME,
	});
}

/**
 * The issues list filtered by a GitHub query string (`?q=`), parsed on the
 * server with `#/lib/search-query`. The query string is the cache key, so
 * back/forward between filters is instant.
 */
export function repositoryIssueSearchQueryOptions({
	repoId,
	query,
}: {
	repoId: number;
	query: string;
}) {
	return queryOptions({
		queryKey: queryKeys.repoIssueSearch(repoId, query),
		queryFn: () => getIssues({ data: { repoId, query } }),
		staleTime: DEFAULT_STALE_TIME,
	});
}

export function repositoryPullRequestSearchQueryOptions({
	repoId,
	query,
}: {
	repoId: number;
	query: string;
}) {
	return queryOptions({
		queryKey: queryKeys.pullRequestSearch(repoId, query),
		queryFn: () => getPullRequests({ data: { repoId, query } }),
		staleTime: DEFAULT_STALE_TIME,
	});
}

export const assignedThreadsQueryOptions = () =>
	queryOptions({
		queryKey: queryKeys.assignedThreads,
		queryFn: () => getAssignedThreads(),
	});

/** `/gist`: the caller's gists, or recent public ones when signed out. */
export const gistIndexQueryOptions = () =>
	queryOptions({
		queryKey: queryKeys.gistIndex,
		queryFn: () => getGistIndex(),
		staleTime: DEFAULT_STALE_TIME,
	});

/** One gist's files at a revision (HEAD when none), with its social data. */
export function gistPageQueryOptions({
	owner,
	id,
	revision,
}: {
	owner: string;
	id: string;
	revision?: string;
}) {
	const rev = revision ?? "HEAD";
	const immutable = /^[0-9a-f]{40}$/i.test(rev);
	return queryOptions({
		queryKey: queryKeys.gistPage(owner, id, rev),
		queryFn: () => getGistPage({ data: { owner, id, revision } }),
		staleTime: immutable ? IMMUTABLE_STALE_TIME : DEFAULT_STALE_TIME,
		gcTime: immutable ? IMMUTABLE_GC_TIME : undefined,
	});
}

export function repoProjectsQueryOptions(
	repoId: number,
	page: number,
	owner: string,
	name: string,
) {
	return queryOptions({
		queryKey: queryKeys.repoProjects(repoId, page),
		queryFn: () => getRepositoryProjects({ data: { owner, name, page } }),
		staleTime: DEFAULT_STALE_TIME,
	});
}
