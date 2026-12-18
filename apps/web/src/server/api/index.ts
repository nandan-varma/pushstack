import { type OperationId, routes } from "@pushstack/api-contract/client";
import { isNotFoundError } from "git-fs-s3";
import { DiffLimitError } from "git-fs-s3/ops";
import { isSameOriginRequest } from "#/lib/oauth-apps";
import { currentRequestId, logError, perfContext } from "../perf-log";
import type { RateStatus } from "../rate-limit";
import { RepositoryCapacityError } from "../repository-capacity";
import { getCurrentUserOptional } from "../session";
import { downloadTarball, downloadZipball } from "./archive";
import { type ApiContext, oauthScopesHeader } from "./auth";
import {
	addStatusCheckContexts,
	deleteAdminBranchProtection,
	deleteBranchProtection,
	deleteDeletionProtection,
	deleteForcePushProtection,
	deletePullRequestReviewProtection,
	getAdminBranchProtection,
	getAllStatusCheckContexts,
	getBranchProtection,
	getDeletionProtection,
	getForcePushProtection,
	getPullRequestReviewProtection,
	getStatusChecksProtection,
	removeStatusCheckContexts,
	removeStatusCheckProtection,
	setAdminBranchProtection,
	setDeletionProtection,
	setForcePushProtection,
	setStatusCheckContexts,
	updateBranchProtection,
	updatePullRequestReviewProtection,
	updateStatusCheckProtection,
} from "./branch-protection";
import { getBranch, listBranches } from "./branches";
import {
	createCheckRunHandler,
	createCheckSuiteHandler,
	createCommitStatusHandler,
	getCheckRunHandler,
	getCheckSuiteHandler,
	getCombinedStatusForRef,
	listCheckRunsForRef,
	listCheckRunsForSuite,
	listCheckSuitesForRef,
	listCommitStatusesForRef,
	updateCheckRunHandler,
} from "./checks";
import {
	createComment,
	deleteComment,
	getComment,
	listComments,
	updateComment,
} from "./comments";
import {
	createCommitCommentHandler,
	deleteCommitCommentHandler,
	getCommitCommentHandler,
	listCommentsForCommit,
	listRepoCommitComments,
	updateCommitCommentHandler,
} from "./commit-comments";
import { compareCommits, getCommitDetail, listCommits } from "./commits";
import { deleteContents, getContents, putContents } from "./contents";
import {
	checkCallerFollows,
	checkUserFollows,
	followAsCaller,
	listFollowedByCaller,
	listFollowersOfCaller,
	listFollowersOfUser,
	listFollowingOfUser,
	unfollowAsCaller,
} from "./following";
import { mergeUpstreamHandler } from "./forks";
import {
	createGistHandler,
	deleteGistHandler,
	getGist,
	getGistRevision,
	listForUser,
	listGists,
	listPublic,
	listStarred,
	updateGistHandler,
} from "./gists";
import {
	checkGistStarred,
	createComment as createGistComment,
	deleteComment as deleteGistComment,
	forkGist,
	getComment as getGistComment,
	listComments as listGistComments,
	listCommits as listGistCommits,
	listForks as listGistForks,
	starGist,
	unstarGist,
	updateComment as updateGistComment,
} from "./gists-social";
import {
	createGitBlob,
	createGitCommit,
	createGitRef,
	createGitTag,
	createGitTree,
	deleteRef,
	getGitBlob,
	getGitCommit,
	getGitTag,
	getGitTree,
	getRef,
	listMatchingRefs,
	listRefs,
	updateGitRef,
} from "./git-data";
import { API_PREFIX, ApiError, errorResponse, notFoundError } from "./http";
import { rejectUnsupportedQuery } from "./input";
import { createIssue, getIssue, listIssues, updateIssue } from "./issues";
import {
	addIssueLabels,
	createLabel,
	deleteIssueLabels,
	deleteLabel,
	getLabel,
	listIssueLabels,
	listRepoLabels,
	removeIssueLabel,
	setIssueLabels,
	updateLabel,
} from "./labels";
import { getMeta, getRoot } from "./meta";
import {
	createMilestone,
	deleteMilestone,
	getMilestone,
	listRepoMilestones,
	updateMilestone,
} from "./milestones";
import {
	deleteThreadSubscription,
	getThread,
	getThreadSubscription,
	listNotificationsForCaller,
	listRepoNotificationsForCaller,
	markNotificationsRead,
	markRepoNotificationsRead,
	markThreadDone,
	markThreadRead,
	putThreadSubscription,
} from "./notifications";
import {
	checkMembership,
	getCallerMembership,
	getMembership,
	getOrganization,
	listCallerMemberships,
	listCallerOrganizations,
	listMembers,
	listOutsideCollaboratorsHandler,
	listUserOrganizations,
	removeMember,
	removeMembership,
	setMembership,
} from "./organizations";
import {
	checkPullMerged,
	createPull,
	getPull,
	listPullCommits,
	listPullFiles,
	listPullRequestedReviewers,
	listPulls,
	mergePull,
	removePullRequestedReviewers,
	requestPullReviewers,
	updatePull,
} from "./pulls";
import {
	applyRateHeaders,
	authenticateMetered,
	canOverlapMetering,
	denyIfKnownExhausted,
	getRateLimit,
	meterApiRequest,
	RateLimitedError,
} from "./rate-limit";
import {
	createCommentReaction,
	createIssueReaction,
	deleteCommentReaction,
	deleteIssueReaction,
	listCommentReactions,
	listIssueReactions,
} from "./reactions";
import {
	createReleaseAssetUploadHandler,
	createReleaseHandler,
	deleteReleaseAssetHandler,
	deleteReleaseHandler,
	finishReleaseAssetUploadHandler,
	generateNotesHandler,
	getLatestRelease,
	getRelease,
	getReleaseAssetHandler,
	getReleaseByTag,
	listReleaseAssetsHandler,
	listRepoReleases,
	updateReleaseAssetHandler,
	updateReleaseHandler,
	uploadReleaseAssetHandler,
	uploadReleaseAssetPartHandler,
} from "./releases";
import {
	createAuthenticatedUserRepository,
	createForkHandler,
	createOrganizationRepository,
	deleteRepositoryHandler,
	generateFromTemplate,
	getRepository,
	getTopics,
	listAuthenticatedUserRepositories,
	listForks,
	listOrganizationRepositories,
	listUserRepositories,
	replaceTopics,
	transferRepositoryHandler,
	updateRepositoryHandler,
} from "./repos";
import { matchApiRoute } from "./routing";
import { searchIssuesHandler, searchRepositoriesHandler } from "./search";
import {
	createGpgKeyForCaller,
	createSshSigningKeyForCaller,
	deleteGpgKeyForCaller,
	deleteSshSigningKeyForCaller,
	getGpgKeyForCaller,
	getSshSigningKeyForCaller,
	listGpgKeysForCaller,
	listSshSigningKeysForCaller,
} from "./signing-keys";
import { listTags } from "./tags";
import {
	checkTeamRepoPermission,
	createTeamHandler,
	deleteTeamHandler,
	getTeam,
	getTeamMembership,
	listChildTeamsHandler,
	listTeamMembersHandler,
	listTeamReposHandler,
	listTeamsHandler,
	removeTeamMembershipHandler,
	removeTeamRepoHandler,
	setTeamMembershipHandler,
	setTeamRepoPermissionHandler,
	updateTeamHandler,
} from "./teams";
import { listEvents, listTimelineItems } from "./timeline";
import {
	getAuthenticatedUser,
	getUser,
	getUserById,
	listPublicKeysForUser,
	listPublicSshKeysForCaller,
} from "./users";
import {
	deleteRepoSubscriptionForCaller,
	getRepoSubscriptionForCaller,
	listRepoWatchers,
	listWatchedByCaller,
	listWatchedByUser,
	putRepoSubscription,
} from "./watching";
import {
	createRepoWebhook,
	deleteRepoWebhook,
	getRepoWebhook,
	getRepoWebhookConfig,
	getRepoWebhookDelivery,
	listRepoWebhookDeliveries,
	listRepoWebhooks,
	pingRepoWebhook,
	redeliverRepoWebhookDelivery,
	updateRepoWebhook,
	updateRepoWebhookConfig,
} from "./webhooks";

type Handler = (ctx: ApiContext) => Promise<Response>;

const HANDLERS = {
	"meta/root": getRoot,
	"meta/get": getMeta,
	"rate-limit/get": getRateLimit,
	"users/get-authenticated": getAuthenticatedUser,
	"orgs/check-membership-for-user": checkMembership,
	"orgs/get": getOrganization,
	"orgs/list-for-authenticated-user": listCallerOrganizations,
	"orgs/list-for-user": listUserOrganizations,
	"orgs/get-membership-for-authenticated-user": getCallerMembership,
	"orgs/get-membership-for-user": getMembership,
	"orgs/list-members": listMembers,
	"orgs/list-memberships-for-authenticated-user": listCallerMemberships,
	"orgs/list-outside-collaborators": listOutsideCollaboratorsHandler,
	"orgs/remove-member": removeMember,
	"orgs/remove-membership-for-user": removeMembership,
	"orgs/set-membership-for-user": setMembership,
	"teams/add-or-update-membership-for-user-in-org": setTeamMembershipHandler,
	"teams/add-or-update-repo-permissions-in-org": setTeamRepoPermissionHandler,
	"teams/check-permissions-for-repo-in-org": checkTeamRepoPermission,
	"teams/create": createTeamHandler,
	"teams/delete-in-org": deleteTeamHandler,
	"teams/get-by-name": getTeam,
	"teams/get-membership-for-user-in-org": getTeamMembership,
	"teams/list": listTeamsHandler,
	"teams/list-child-in-org": listChildTeamsHandler,
	"teams/list-members-in-org": listTeamMembersHandler,
	"teams/list-repos-in-org": listTeamReposHandler,
	"teams/remove-membership-for-user-in-org": removeTeamMembershipHandler,
	"teams/remove-repo-in-org": removeTeamRepoHandler,
	"teams/update-in-org": updateTeamHandler,

	"users/list-gpg-keys-for-authenticated-user": listGpgKeysForCaller,
	"users/create-gpg-key-for-authenticated-user": createGpgKeyForCaller,
	"users/get-gpg-key-for-authenticated-user": getGpgKeyForCaller,
	"users/delete-gpg-key-for-authenticated-user": deleteGpgKeyForCaller,
	"users/list-public-ssh-keys-for-authenticated-user":
		listPublicSshKeysForCaller,
	"users/list-public-keys-for-user": listPublicKeysForUser,
	"users/list-ssh-signing-keys-for-authenticated-user":
		listSshSigningKeysForCaller,
	"users/create-ssh-signing-key-for-authenticated-user":
		createSshSigningKeyForCaller,
	"users/get-ssh-signing-key-for-authenticated-user": getSshSigningKeyForCaller,
	"users/delete-ssh-signing-key-for-authenticated-user":
		deleteSshSigningKeyForCaller,
	"repos/list-for-authenticated-user": listAuthenticatedUserRepositories,
	"repos/create-for-authenticated-user": createAuthenticatedUserRepository,
	"users/list-followers-for-authenticated-user": listFollowersOfCaller,
	"users/list-followed-by-authenticated-user": listFollowedByCaller,
	"users/check-person-is-followed-by-authenticated": checkCallerFollows,
	"users/follow": followAsCaller,
	"users/unfollow": unfollowAsCaller,
	"activity/list-watched-repos-for-authenticated-user": listWatchedByCaller,
	"users/get-by-id": getUserById,
	"users/get-by-username": getUser,
	"repos/list-for-user": listUserRepositories,
	"repos/list-for-org": listOrganizationRepositories,
	"repos/create-in-org": createOrganizationRepository,
	"search/repos": searchRepositoriesHandler,
	"search/issues-and-pull-requests": searchIssuesHandler,
	"users/list-followers-for-user": listFollowersOfUser,
	"users/list-following-for-user": listFollowingOfUser,
	"users/check-following-for-user": checkUserFollows,
	"activity/list-repos-watched-by-user": listWatchedByUser,
	"activity/list-notifications-for-authenticated-user":
		listNotificationsForCaller,
	"activity/mark-notifications-as-read": markNotificationsRead,
	"activity/get-thread-subscription-for-authenticated-user":
		getThreadSubscription,
	"activity/set-thread-subscription": putThreadSubscription,
	"activity/delete-thread-subscription": deleteThreadSubscription,
	"activity/get-thread": getThread,
	"activity/mark-thread-as-read": markThreadRead,
	"activity/mark-thread-as-done": markThreadDone,
	"repos/get": getRepository,
	"repos/update": updateRepositoryHandler,
	"repos/delete": deleteRepositoryHandler,
	"repos/get-all-topics": getTopics,
	"repos/replace-all-topics": replaceTopics,
	"repos/transfer": transferRepositoryHandler,
	"repos/create-using-template": generateFromTemplate,
	"repos/create-fork": createForkHandler,
	"repos/list-forks": listForks,
	"repos/merge-upstream": mergeUpstreamHandler,
	"gists/list": listGists,
	"gists/list-public": listPublic,
	"gists/list-starred": listStarred,
	"gists/list-for-user": listForUser,
	"gists/create": createGistHandler,
	"gists/get": getGist,
	"gists/get-revision": getGistRevision,
	"gists/update": updateGistHandler,
	"gists/delete": deleteGistHandler,
	"gists/check-is-starred": checkGistStarred,
	"gists/star": starGist,
	"gists/unstar": unstarGist,
	"gists/list-forks": listGistForks,
	"gists/fork": forkGist,
	"gists/list-commits": listGistCommits,
	"gists/list-comments": listGistComments,
	"gists/create-comment": createGistComment,
	"gists/get-comment": getGistComment,
	"gists/update-comment": updateGistComment,
	"gists/delete-comment": deleteGistComment,
	"activity/list-watchers-for-repo": listRepoWatchers,
	"activity/get-repo-subscription": getRepoSubscriptionForCaller,
	"activity/set-repo-subscription": putRepoSubscription,
	"activity/delete-repo-subscription": deleteRepoSubscriptionForCaller,
	"activity/list-repo-notifications-for-authenticated-user":
		listRepoNotificationsForCaller,
	"activity/mark-repo-notifications-as-read": markRepoNotificationsRead,
	"repos/list-branches": listBranches,
	"repos/get-branch-protection": getBranchProtection,
	"repos/update-branch-protection": updateBranchProtection,
	"repos/delete-branch-protection": deleteBranchProtection,
	"repos/get-status-checks-protection": getStatusChecksProtection,
	"repos/update-status-check-protection": updateStatusCheckProtection,
	"repos/remove-status-check-protection": removeStatusCheckProtection,
	"repos/get-all-status-check-contexts": getAllStatusCheckContexts,
	"repos/add-status-check-contexts": addStatusCheckContexts,
	"repos/set-status-check-contexts": setStatusCheckContexts,
	"repos/remove-status-check-contexts": removeStatusCheckContexts,
	"repos/get-pull-request-review-protection": getPullRequestReviewProtection,
	"repos/update-pull-request-review-protection":
		updatePullRequestReviewProtection,
	"repos/delete-pull-request-review-protection":
		deletePullRequestReviewProtection,
	"repos/get-admin-branch-protection": getAdminBranchProtection,
	"repos/set-admin-branch-protection": setAdminBranchProtection,
	"repos/delete-admin-branch-protection": deleteAdminBranchProtection,
	"repos/get-force-push-protection": getForcePushProtection,
	"repos/set-force-push-protection": setForcePushProtection,
	"repos/delete-force-push-protection": deleteForcePushProtection,
	"repos/get-deletion-protection": getDeletionProtection,
	"repos/set-deletion-protection": setDeletionProtection,
	"repos/delete-deletion-protection": deleteDeletionProtection,
	"repos/get-branch": getBranch,
	"repos/list-tags": listTags,
	"repos/list-webhooks": listRepoWebhooks,
	"repos/create-webhook": createRepoWebhook,
	"repos/get-webhook": getRepoWebhook,
	"repos/update-webhook": updateRepoWebhook,
	"repos/delete-webhook": deleteRepoWebhook,
	"repos/get-webhook-config-for-repo": getRepoWebhookConfig,
	"repos/update-webhook-config-for-repo": updateRepoWebhookConfig,
	"repos/ping-webhook": pingRepoWebhook,
	"repos/list-webhook-deliveries": listRepoWebhookDeliveries,
	"repos/get-webhook-delivery": getRepoWebhookDelivery,
	"repos/redeliver-webhook-delivery": redeliverRepoWebhookDelivery,
	"repos/list-releases": listRepoReleases,
	"repos/create-release": createReleaseHandler,
	"repos/generate-release-notes": generateNotesHandler,
	"repos/get-latest-release": getLatestRelease,
	"repos/get-release-by-tag": getReleaseByTag,
	"repos/get-release-asset": getReleaseAssetHandler,
	"repos/update-release-asset": updateReleaseAssetHandler,
	"repos/delete-release-asset": deleteReleaseAssetHandler,
	"repos/upload-release-asset-part": uploadReleaseAssetPartHandler,
	"repos/finish-release-asset-upload": finishReleaseAssetUploadHandler,
	"repos/get-release": getRelease,
	"repos/update-release": updateReleaseHandler,
	"repos/delete-release": deleteReleaseHandler,
	"repos/list-release-assets": listReleaseAssetsHandler,
	"repos/upload-release-asset": uploadReleaseAssetHandler,
	"repos/create-release-asset-upload": createReleaseAssetUploadHandler,
	"repos/get-content": getContents,
	"repos/download-tarball-archive": downloadTarball,
	"repos/download-zipball-archive": downloadZipball,
	"repos/create-or-update-file-contents": putContents,
	"repos/delete-file": deleteContents,
	"repos/list-commits": listCommits,
	"repos/list-commit-comments-for-repo": listRepoCommitComments,
	"repos/get-commit-comment": getCommitCommentHandler,
	"repos/update-commit-comment": updateCommitCommentHandler,
	"repos/delete-commit-comment": deleteCommitCommentHandler,
	"repos/list-comments-for-commit": listCommentsForCommit,
	"repos/create-commit-comment": createCommitCommentHandler,
	"repos/create-commit-status": createCommitStatusHandler,
	"repos/list-commit-statuses-for-ref": listCommitStatusesForRef,
	"repos/get-combined-status-for-ref": getCombinedStatusForRef,
	"checks/create": createCheckRunHandler,
	"checks/get": getCheckRunHandler,
	"checks/update": updateCheckRunHandler,
	"checks/create-suite": createCheckSuiteHandler,
	"checks/get-suite": getCheckSuiteHandler,
	"checks/list-for-suite": listCheckRunsForSuite,
	"checks/list-for-ref": listCheckRunsForRef,
	"checks/list-suites-for-ref": listCheckSuitesForRef,
	"repos/get-commit": getCommitDetail,
	"repos/compare-commits": compareCommits,
	"git/get-ref": getRef,
	"git/list-refs": listRefs,
	"git/list-matching-refs": listMatchingRefs,
	"git/delete-ref": deleteRef,
	"git/get-commit": getGitCommit,
	"git/get-tree": getGitTree,
	"git/get-blob": getGitBlob,
	"git/create-ref": createGitRef,
	"git/update-ref": updateGitRef,
	"git/create-blob": createGitBlob,
	"git/create-tree": createGitTree,
	"git/create-commit": createGitCommit,
	"git/get-tag": getGitTag,
	"git/create-tag": createGitTag,
	"issues/list-for-repo": listIssues,
	"issues/create": createIssue,
	"issues/get-comment": getComment,
	"issues/update-comment": updateComment,
	"issues/delete-comment": deleteComment,
	"reactions/list-for-issue-comment": listCommentReactions,
	"reactions/create-for-issue-comment": createCommentReaction,
	"reactions/delete-for-issue-comment": deleteCommentReaction,
	"issues/get": getIssue,
	"issues/update": updateIssue,
	"issues/list-comments": listComments,
	"issues/create-comment": createComment,
	"issues/list-events-for-timeline": listTimelineItems,
	"issues/list-events": listEvents,
	"reactions/list-for-issue": listIssueReactions,
	"reactions/create-for-issue": createIssueReaction,
	"reactions/delete-for-issue": deleteIssueReaction,
	"issues/list-labels-on-issue": listIssueLabels,
	"issues/add-labels": addIssueLabels,
	"issues/set-labels": setIssueLabels,
	"issues/remove-all-labels": deleteIssueLabels,
	"issues/remove-label": removeIssueLabel,
	"pulls/list": listPulls,
	"pulls/create": createPull,
	"pulls/get": getPull,
	"pulls/update": updatePull,
	"pulls/check-if-merged": checkPullMerged,
	"pulls/merge": mergePull,
	"pulls/list-commits": listPullCommits,
	"pulls/list-files": listPullFiles,
	"pulls/list-requested-reviewers": listPullRequestedReviewers,
	"pulls/request-reviewers": requestPullReviewers,
	"pulls/remove-requested-reviewers": removePullRequestedReviewers,
	"issues/list-labels-for-repo": listRepoLabels,
	"issues/create-label": createLabel,
	"issues/get-label": getLabel,
	"issues/update-label": updateLabel,
	"issues/delete-label": deleteLabel,
	"issues/list-milestones": listRepoMilestones,
	"issues/create-milestone": createMilestone,
	"issues/get-milestone": getMilestone,
	"issues/update-milestone": updateMilestone,
	"issues/delete-milestone": deleteMilestone,
} satisfies Record<OperationId, Handler>;

/** Every method the route table uses; `routes/api/v3.$.ts` must serve each. */
export const API_METHODS: ReadonlySet<string> = new Set(
	Object.values(routes).map((route) => route.method),
);

export function handleApiRequest(request: Request): Promise<Response> {
	const url = new URL(request.url);
	const pathname = url.pathname.startsWith(API_PREFIX)
		? url.pathname.slice(API_PREFIX.length)
		: url.pathname;
	const method = request.method === "HEAD" ? "GET" : request.method;
	const matched = matchApiRoute(method, pathname);
	// One request id from here on: the perf tree, logs and the response header
	// (GitHub's X-GitHub-Request-Id) all carry it.
	return perfContext(
		`api ${method} ${matched?.pattern ?? "(no route)"}`,
		async () => {
			const response = await dispatch(request, url, pathname, matched);
			const requestId = currentRequestId();
			if (requestId) response.headers.set("X-GitHub-Request-Id", requestId);
			return response;
		},
	);
}

async function dispatch(
	request: Request,
	url: URL,
	pathname: string,
	matched: ReturnType<typeof matchApiRoute>,
): Promise<Response> {
	const isHead = request.method === "HEAD";
	let rate: RateStatus | null = null;
	try {
		// Credentials are checked even on unknown routes: a bad token is a 401
		// everywhere, as on GitHub.
		let caller = await authenticateMetered(request);
		// Browser multipart PUTs may use the session; all other REST operations
		// still require a PAT. Reject cross-origin requests before reading cookies.
		if (
			!caller &&
			matched?.id === "repos/upload-release-asset-part" &&
			isSameOriginRequest(request)
		) {
			const user = await getCurrentUserOptional();
			if (user) caller = { userId: user.id, scopes: ["repo:write"] };
		}
		// /rate_limit reports the buckets and is never counted, as on GitHub.
		const metered = matched?.id !== "rate-limit/get";
		if (metered) denyIfKnownExhausted(request, caller);
		if (!matched) {
			if (metered) rate = await meterApiRequest(request, caller);
			throw notFoundError();
		}
		const handle = async () => {
			rejectUnsupportedQuery(url, matched.id);
			return HANDLERS[matched.id]({
				request,
				url,
				params: matched.params,
				caller,
			});
		};
		let response: Response;
		if (metered && canOverlapMetering(request)) {
			// Safe reads run while the count is in flight, saving a serial
			// database round trip. An over-limit result discards the work, so
			// the handler may run once per instance before the bucket is known
			// exhausted; after that the caller is refused above, before it runs.
			const handling = handle();
			handling.catch(() => {});
			rate = await meterApiRequest(request, caller);
			response = await handling;
		} else {
			if (metered) rate = await meterApiRequest(request, caller);
			response = await handle();
		}
		const scopes = caller && oauthScopesHeader(caller.scopes);
		if (scopes) response.headers.set("X-OAuth-Scopes", scopes);
		return applyRateHeaders(
			isHead
				? new Response(null, {
						status: response.status,
						headers: response.headers,
					})
				: response,
			rate,
		);
	} catch (error) {
		if (error instanceof RateLimitedError) {
			return applyRateHeaders(errorResponse(error), error.rate);
		}
		if (error instanceof ApiError)
			return applyRateHeaders(errorResponse(error), rate);
		if (error instanceof RepositoryCapacityError)
			return applyRateHeaders(
				errorResponse(new ApiError(422, error.message)),
				rate,
			);
		if (error instanceof DiffLimitError)
			return applyRateHeaders(
				errorResponse(new ApiError(406, error.message)),
				rate,
			);
		if (isNotFoundError(error)) {
			return applyRateHeaders(errorResponse(notFoundError()), rate);
		}
		logError("api", `${request.method} ${pathname} failed`, error);
		return applyRateHeaders(
			errorResponse(new ApiError(500, "Server Error")),
			rate,
		);
	}
}
