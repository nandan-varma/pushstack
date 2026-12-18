/**
 * GitHub's resource shapes as PushStack serves them: GitHub's names and
 * types, with fields PushStack has no equivalent for omitted (never renamed).
 * Objects are strict, so a field the server adds or drops is drift.
 */
import { z } from "zod";

const timestamp = z.iso.datetime();
const url = z.string();
const sha = z.string().regex(/^[0-9a-f]{40}$/);
const count = z.number().int().nonnegative();

export const simpleUser = z.strictObject({
	login: z.string(),
	id: z.number().int(),
	node_id: z.string(),
	avatar_url: z.string().nullable(),
	url,
	html_url: url,
	type: z.literal("User"),
	site_admin: z.boolean(),
});

export const simpleOrganization = z.strictObject({
	login: z.string(),
	id: z.number().int(),
	url,
	html_url: url,
	description: z.string().nullable(),
});

/**
 * An organization's profile, pinned to the keys `gh api orgs/cli --jq keys`
 * returns. Values PushStack does not track (company, gists, projects) are
 * fixed rather than omitted, so the shape never drifts.
 */
export const organization = z.strictObject({
	login: z.string(),
	id: z.number().int(),
	node_id: z.string(),
	url,
	repos_url: url,
	events_url: url,
	hooks_url: url,
	issues_url: url,
	members_url: url,
	public_members_url: url,
	avatar_url: z.string().nullable(),
	description: z.string().nullable(),
	name: z.string().nullable(),
	company: z.string().nullable(),
	blog: z.string().nullable(),
	location: z.string().nullable(),
	email: z.string().nullable(),
	twitter_username: z.string().nullable(),
	is_verified: z.boolean(),
	has_organization_projects: z.boolean(),
	has_repository_projects: z.boolean(),
	public_repos: count,
	public_gists: count,
	followers: count,
	following: count,
	html_url: url,
	created_at: timestamp,
	updated_at: timestamp,
	archived_at: timestamp.nullable(),
	type: z.literal("Organization"),
});

/** A repository's `owner`: a user, or an organization with GitHub's same keys. */
export const repositoryOwner = z.strictObject({
	...simpleUser.shape,
	type: z.enum(["User", "Organization"]),
});

/** GitHub's organization membership: the caller's relation to one organization. */
export const organizationMembership = z.strictObject({
	url,
	state: z.enum(["active", "pending"]),
	role: z.enum(["admin", "member"]),
	organization_url: url,
	organization: simpleOrganization,
	user: simpleUser,
});

export const publicUser = z.strictObject({
	...simpleUser.shape,
	name: z.string().nullable(),
	email: z.string().nullable(),
	public_repos: count,
	followers: count,
	following: count,
	created_at: timestamp,
	updated_at: timestamp,
});

/** `GET /user`: the profile plus the caller's private counts. */
export const privateUser = z.strictObject({
	...publicUser.shape,
	total_private_repos: count,
	owned_private_repos: count,
});

const repositoryFields = {
	id: z.number().int(),
	node_id: z.string(),
	name: z.string(),
	full_name: z.string(),
	private: z.boolean(),
	owner: repositoryOwner,
	html_url: url,
	description: z.string().nullable(),
	fork: z.boolean(),
	homepage: z.string().nullable(),
	topics: z.array(z.string()),
	is_template: z.boolean(),
	has_issues: z.boolean(),
	has_wiki: z.boolean(),
	has_projects: z.boolean(),
	has_discussions: z.boolean(),
	/** The merge methods pull requests may use (`merge`, `squash`, `rebase`). */
	allow_merge_commit: z.boolean(),
	allow_squash_merge: z.boolean(),
	allow_rebase_merge: z.boolean(),
	url,
	clone_url: url,
	created_at: timestamp,
	updated_at: timestamp,
	default_branch: z.string(),
	visibility: z.enum(["public", "private"]),
	archived: z.boolean(),
	disabled: z.boolean(),
	stargazers_count: count,
	/** Stars, as on GitHub (people watching are `subscribers_count`). */
	watchers_count: count,
	watchers: count,
	/** People watching; only `GET /repos/{owner}/{repo}` carries it. */
	subscribers_count: count.optional(),
	forks_count: count,
	/** Open issues and open pull requests combined, as on GitHub. */
	open_issues_count: count,
	/** The caller's access; present when the request is authenticated. */
	permissions: z
		.strictObject({ admin: z.boolean(), push: z.boolean(), pull: z.boolean() })
		.optional(),
};

/**
 * A repository as GitHub nests it: a fork's `parent` (its direct parent) and
 * `source` (the root of its fork network). Neither nests again.
 */
export const repository = z.strictObject({
	...repositoryFields,
	parent: z.strictObject(repositoryFields).optional(),
	source: z.strictObject(repositoryFields).optional(),
});

/** GitHub's repository permission names, as team grants and memberships use them. */
export const teamPermission = z.enum([
	"pull",
	"triage",
	"push",
	"maintain",
	"admin",
]);

const teamFields = {
	id: z.number().int(),
	node_id: z.string(),
	url,
	html_url: url,
	name: z.string(),
	slug: z.string(),
	description: z.string().nullable(),
	privacy: z.enum(["closed", "secret"]),
	notification_setting: z.enum([
		"notifications_enabled",
		"notifications_disabled",
	]),
	permission: teamPermission,
	members_url: url,
	repositories_url: url,
	members_count: count,
	repos_count: count,
	created_at: timestamp,
	updated_at: timestamp,
	organization: simpleOrganization,
};

/**
 * A team: GitHub's object with its parent serialized one level (the parent's
 * own `parent` is null, so the shape cannot recurse).
 */
export const team = z.strictObject({
	...teamFields,
	parent: z.strictObject(teamFields).nullable(),
});

/** One user's membership of a team. */
export const teamMembership = z.strictObject({
	url,
	role: z.enum(["member", "maintainer"]),
	state: z.literal("active"),
});

/** A repository as a team's grant names it, with the team's role on it. */
export const teamRepository = z.strictObject({
	...repository.shape,
	role_name: teamPermission,
	permissions: z.strictObject({
		admin: z.boolean(),
		push: z.boolean(),
		pull: z.boolean(),
		triage: z.boolean(),
		maintain: z.boolean(),
	}),
});

/**
 * A repository webhook's `config`. A stored secret is never returned: it reads
 * as `********`, and as `""` when there is none.
 */
export const webhookConfig = z.strictObject({
	content_type: z.enum(["json", "form"]),
	insecure_ssl: z.literal("0"),
	secret: z.string(),
	url,
});

/** A repository webhook (GitHub's `Repository` hook). */
export const webhook = z.strictObject({
	type: z.literal("Repository"),
	id: z.number().int(),
	name: z.literal("web"),
	active: z.boolean(),
	events: z.array(z.string()),
	config: webhookConfig,
	created_at: timestamp,
	updated_at: timestamp,
	url,
	test_url: url,
	ping_url: url,
	deliveries_url: url,
	last_response: z.strictObject({
		code: z.number().int().nullable(),
		status: z.string().nullable(),
		message: z.string().nullable(),
	}),
});

/**
 * One recorded webhook delivery. Payloads are the exact bytes sent (text), and
 * `null` when the payload was not retained or none was stored.
 */
export const webhookDelivery = z.strictObject({
	id: z.number().int(),
	guid: z.string(),
	delivered_at: timestamp,
	redelivery: z.boolean(),
	duration: z.number().int(),
	status: z.enum(["success", "failure"]),
	status_code: z.number().int().nullable(),
	event: z.string(),
	action: z.string().nullable(),
	repository_id: z.number().int(),
	installation_id: z.null(),
	throttled_at: z.null(),
});

/** The single-delivery read: its payloads as GitHub also returns them. */
export const webhookDeliveryDetail = z.strictObject({
	...webhookDelivery.shape,
	url,
	request: z.strictObject({
		headers: z.record(z.string(), z.string()),
		payload: z.string().nullable(),
	}),
	response: z.strictObject({
		headers: z.record(z.string(), z.string()).nullable(),
		payload: z.string().nullable(),
	}),
});

export const label = z.strictObject({
	id: z.number().int(),
	url,
	name: z.string(),
	color: z.string().regex(/^[0-9a-f]{6}$/),
	default: z.boolean(),
	description: z.string().nullable(),
});

export const milestone = z.strictObject({
	url,
	html_url: url,
	labels_url: url,
	id: z.number().int(),
	node_id: z.string(),
	number: z.number().int().positive(),
	state: z.enum(["open", "closed"]),
	title: z.string(),
	description: z.string().nullable(),
	creator: simpleUser.nullable(),
	open_issues: count,
	closed_issues: count,
	created_at: timestamp,
	updated_at: timestamp,
	closed_at: timestamp.nullable(),
	due_on: timestamp.nullable(),
});

/** GitHub's reaction `content` values. */
export const reactionContent = z.enum([
	"+1",
	"-1",
	"laugh",
	"confused",
	"heart",
	"hooray",
	"rocket",
	"eyes",
]);

/** The `reactions` rollup on an issue or comment. */
export const reactionRollup = z.strictObject({
	url,
	total_count: count,
	"+1": count,
	"-1": count,
	laugh: count,
	confused: count,
	heart: count,
	hooray: count,
	rocket: count,
	eyes: count,
});

export const reaction = z.strictObject({
	id: z.number().int(),
	node_id: z.string(),
	user: simpleUser.nullable(),
	content: reactionContent,
	created_at: timestamp,
});

const issueState = z.enum(["open", "closed"]);
export const stateReason = z.enum(["completed", "not_planned", "reopened"]);

/** An issue; a pull request listed through the issues endpoints carries `pull_request`. */
export const issue = z.strictObject({
	id: z.number().int(),
	url,
	repository_url: url,
	labels_url: url,
	comments_url: url,
	events_url: url,
	html_url: url,
	number: z.number().int().positive(),
	state: issueState,
	title: z.string(),
	body: z.string().nullable(),
	user: simpleUser,
	labels: z.array(label),
	assignees: z.array(simpleUser),
	assignee: simpleUser.nullable(),
	locked: z.boolean(),
	active_lock_reason: z.string().nullable(),
	comments: count,
	milestone: milestone.nullable(),
	created_at: timestamp,
	updated_at: timestamp,
	closed_at: timestamp.nullable(),
	state_reason: stateReason.nullable(),
	reactions: reactionRollup,
	/** Single-issue reads only. */
	closed_by: simpleUser.nullable().optional(),
	pull_request: z
		.strictObject({
			url,
			html_url: url,
			diff_url: url,
			patch_url: url,
			merged_at: timestamp.nullable(),
		})
		.optional(),
});

export const issueComment = z.strictObject({
	id: z.number().int(),
	node_id: z.string(),
	url,
	html_url: url,
	issue_url: url,
	user: simpleUser,
	created_at: timestamp,
	updated_at: timestamp,
	body: z.string(),
	reactions: reactionRollup,
});

/** A commit comment (`GET …/comments/{id}`). */
export const commitComment = z.strictObject({
	id: z.number().int(),
	url,
	html_url: url,
	body: z.string(),
	path: z.string().nullable(),
	position: z.number().int().nullable(),
	line: z.number().int().nullable(),
	commit_id: sha,
	user: simpleUser,
	created_at: timestamp,
	updated_at: timestamp,
	reactions: reactionRollup,
});

/** A repository as other resources embed it (GitHub's `minimal-repository`). */
export const minimalRepository = z.strictObject({
	id: z.number().int(),
	node_id: z.string(),
	name: z.string(),
	full_name: z.string(),
	owner: simpleUser,
	private: z.boolean(),
	html_url: url,
	description: z.string().nullable(),
	fork: z.boolean(),
	url,
});

const statusState = z.enum(["error", "failure", "pending", "success"]);

/** A commit status (`POST …/statuses/{sha}`, `GET …/commits/{ref}/statuses`). */
export const commitStatus = z.strictObject({
	url,
	avatar_url: z.string().nullable(),
	id: z.number().int(),
	state: statusState,
	description: z.string().nullable(),
	target_url: z.string().nullable(),
	context: z.string(),
	created_at: timestamp,
	updated_at: timestamp,
	creator: simpleUser,
});

/** One status inside the combined status. */
export const simpleCommitStatus = z.strictObject({
	description: z.string().nullable(),
	id: z.number().int(),
	state: statusState,
	context: z.string(),
	target_url: z.string().nullable(),
	required: z.boolean().nullable(),
	avatar_url: z.string().nullable(),
	url,
	created_at: timestamp,
	updated_at: timestamp,
});

/** `GET …/commits/{ref}/status`. */
export const combinedCommitStatus = z.strictObject({
	state: statusState,
	statuses: z.array(simpleCommitStatus),
	sha,
	total_count: count,
	repository: minimalRepository,
	commit_url: url,
	url,
});

const checkConclusion = z.enum([
	"action_required",
	"cancelled",
	"failure",
	"neutral",
	"success",
	"skipped",
	"stale",
	"timed_out",
]);

/** A check run (`POST …/check-runs`, `GET …/check-runs/{id}`). */
export const checkRun = z.strictObject({
	id: z.number().int(),
	head_sha: sha,
	external_id: z.string().nullable(),
	url,
	html_url: url.nullable(),
	details_url: url.nullable(),
	status: z.enum(["queued", "in_progress", "completed"]),
	conclusion: checkConclusion.nullable(),
	started_at: timestamp.nullable(),
	completed_at: timestamp.nullable(),
	output: z.strictObject({
		title: z.string().nullable(),
		summary: z.string().nullable(),
		text: z.string().nullable(),
		annotations_count: count,
	}),
	name: z.string(),
	check_suite: z.strictObject({ id: z.number().int() }),
});

/** A check suite (`GET …/check-suites/{id}`). */
export const checkSuite = z.strictObject({
	id: z.number().int(),
	head_branch: z.string().nullable(),
	head_sha: sha,
	status: z.enum(["queued", "in_progress", "completed"]),
	conclusion: checkConclusion.nullable(),
	url,
	created_at: timestamp,
	updated_at: timestamp,
	latest_check_runs_count: count,
	check_runs_url: url,
	repository: minimalRepository,
});

const eventBase = {
	id: z.number().int(),
	url,
	actor: simpleUser,
	created_at: timestamp,
	commit_id: sha.nullable(),
	commit_url: url.nullable(),
	performed_via_github_app: z.null(),
};

/** An issue event (`GET …/issues/{n}/events`), one variant per `event`. */
export const issueEvent = z.discriminatedUnion("event", [
	z.strictObject({
		...eventBase,
		event: z.literal("closed"),
		state_reason: z.enum(["completed", "not_planned"]),
	}),
	z.strictObject({
		...eventBase,
		event: z.literal("reopened"),
		state_reason: z.literal("reopened"),
	}),
	z.strictObject({
		...eventBase,
		event: z.literal("merged"),
		commit_id: sha,
		commit_url: url,
		state_reason: z.null(),
	}),
	z.strictObject({
		...eventBase,
		event: z.literal("referenced"),
		commit_id: sha,
		commit_url: url,
	}),
	z.strictObject({
		...eventBase,
		event: z.literal("cross-referenced"),
		source: z.strictObject({
			type: z.enum(["issue", "pull_request"]),
			issue: issue.nullable(),
		}),
	}),
	z.strictObject({ ...eventBase, event: z.literal("head_ref_deleted") }),
	z.strictObject({
		...eventBase,
		event: z.literal(["ready_for_review", "convert_to_draft"]),
	}),
	z.strictObject({
		...eventBase,
		event: z.literal("renamed"),
		rename: z.strictObject({ from: z.string(), to: z.string() }),
	}),
	z.strictObject({
		...eventBase,
		event: z.literal(["labeled", "unlabeled"]),
		label: z.strictObject({ name: z.string(), color: z.string() }),
	}),
	z.strictObject({
		...eventBase,
		event: z.literal(["review_requested", "review_request_removed"]),
		review_requester: simpleUser,
		requested_reviewer: simpleUser,
	}),
	z.strictObject({
		...eventBase,
		event: z.literal(["milestoned", "demilestoned"]),
		milestone: z.strictObject({ title: z.string() }),
	}),
	z.strictObject({
		...eventBase,
		event: z.literal(["assigned", "unassigned"]),
		/** A partial user: the event records the login and name only. */
		assignee: z.strictObject({
			login: z.string(),
			name: z.string().nullable(),
			type: z.literal("User"),
		}),
	}),
]);

const href = z.strictObject({ href: url });

/** `GET …/pulls/{n}/requested_reviewers`: users and (not yet supported) teams. */
export const requestedReviewers = z.strictObject({
	users: z.array(simpleUser),
	teams: z.array(z.never()),
});

/** A submitted pull request review on the timeline (GitHub's `reviewed` item). */
export const reviewedItem = z.strictObject({
	event: z.literal("reviewed"),
	id: z.number().int(),
	user: simpleUser,
	body: z.string().nullable(),
	state: z.enum(["approved", "changes_requested", "commented"]),
	html_url: url,
	pull_request_url: url,
	author_association: z.enum(["OWNER", "COLLABORATOR", "NONE"]),
	_links: z.strictObject({ html: href, pull_request: href }),
	submitted_at: timestamp,
	commit_id: sha.nullable(),
});

/** A timeline item: an issue event, a comment as a `commented` event, or a review. */
export const timelineItem = z.union([
	issueEvent,
	z.strictObject({
		...issueComment.shape,
		event: z.literal("commented"),
		actor: simpleUser,
	}),
	reviewedItem,
]);

/** A commit author/committer; emails are a noreply placeholder. */
export const gitIdentity = z.strictObject({
	name: z.string(),
	email: z.string(),
	date: timestamp,
});

const parentRef = z.strictObject({ sha, url, html_url: url });

/** GitHub's REST `verification.reason` values for commits and annotated tags. */
export const verificationReason = z.enum([
	"valid",
	"unsigned",
	"unknown_key",
	"bad_email",
	"unverified_email",
	"no_user",
	"invalid",
	"malformed_signature",
	"unknown_signature_type",
	"expired_key",
	"not_signing_key",
]);

/** The `verification` object on a commit or annotated tag. */
export const commitVerification = z.strictObject({
	verified: z.boolean(),
	reason: verificationReason,
	signature: z.string().nullable(),
	payload: z.string().nullable(),
	verified_at: timestamp.nullable(),
});

/** GitHub's `Commit` (`GET …/commits`, `…/pulls/{n}/commits`). */
export const commit = z.strictObject({
	sha,
	node_id: z.string(),
	commit: z.strictObject({
		url,
		author: gitIdentity,
		committer: gitIdentity,
		message: z.string(),
		tree: z.strictObject({ sha, url }),
		comment_count: count,
	}),
	url,
	html_url: url,
	comments_url: url,
	/** Commits aren't linked to accounts (yet). */
	author: simpleUser.nullable(),
	committer: simpleUser.nullable(),
	parents: z.array(parentRef),
	verification: commitVerification,
});

/** A changed file of a diff (pull request files, a commit, a comparison). */
export const diffEntry = z.strictObject({
	sha,
	filename: z.string(),
	status: z.enum([
		"added",
		"removed",
		"modified",
		"renamed",
		"copied",
		"changed",
		"unchanged",
	]),
	additions: count,
	deletions: count,
	changes: count,
	blob_url: url,
	raw_url: url,
	contents_url: url,
	/** Absent for binary, oversized and over-budget files. */
	patch: z.string().optional(),
});

/** `GET …/commits/{ref}`: the commit with its diff. */
export const commitDetail = z.strictObject({
	...commit.shape,
	stats: z.strictObject({ total: count, additions: count, deletions: count }),
	files: z.array(diffEntry),
});

export const comparison = z.strictObject({
	url,
	html_url: url,
	permalink_url: url,
	diff_url: url,
	patch_url: url,
	base_commit: commit,
	merge_base_commit: commit,
	status: z.enum(["identical", "ahead", "behind", "diverged"]),
	ahead_by: count,
	behind_by: count,
	total_commits: count,
	commits: z.array(commit),
	files: z.array(diffEntry),
});

const commitRef = z.strictObject({ sha, url });

export const shortBranch = z.strictObject({
	name: z.string(),
	commit: commitRef,
	protected: z.boolean(),
});

export const branch = z.strictObject({
	name: z.string(),
	commit,
	_links: z.strictObject({ self: url, html: url }),
	protected: z.boolean(),
});

export const tag = z.strictObject({ name: z.string(), commit: commitRef });

/** A `{url, enabled}` toggle of a protected branch (`enforce_admins`, …). */
export const branchProtectionToggle = z.strictObject({
	url,
	enabled: z.boolean(),
});

/**
 * `required_status_checks` of a protection rule, alone on its sub-resource and
 * nested in {@link branchProtection}. `contexts` is GitHub's deprecated list;
 * `checks` is the same contexts with their app.
 */
export const branchProtectionRequiredStatusChecks = z.strictObject({
	url,
	strict: z.boolean(),
	contexts: z.array(z.string()),
	contexts_url: url,
	checks: z.array(
		z.strictObject({
			context: z.string(),
			app_id: z.number().int().nullable(),
		}),
	),
});

export const branchProtectionRequiredPullRequestReviews = z.strictObject({
	url,
	dismissal_restrictions: z.strictObject({
		users: z.array(simpleUser),
		teams: z.array(z.never()),
		apps: z.array(z.never()),
	}),
	dismiss_stale_reviews: z.boolean(),
	require_code_owner_reviews: z.boolean(),
	required_approving_review_count: z.number().int(),
	bypass_pull_request_allowances: z.strictObject({
		users: z.array(simpleUser),
		teams: z.array(z.never()),
		apps: z.array(z.never()),
	}),
});

/** `GET …/branches/{branch}/protection`: GitHub's classic protection object. */
export const branchProtection = z.strictObject({
	url,
	required_status_checks: branchProtectionRequiredStatusChecks.nullable(),
	required_pull_request_reviews:
		branchProtectionRequiredPullRequestReviews.nullable(),
	required_signatures: z.strictObject({ enabled: z.boolean() }),
	enforce_admins: branchProtectionToggle,
	required_linear_history: z.strictObject({ enabled: z.boolean() }),
	allow_force_pushes: z.strictObject({ enabled: z.boolean() }),
	allow_deletions: z.strictObject({ enabled: z.boolean() }),
	block_creations: z.strictObject({ enabled: z.boolean() }),
	required_conversation_resolution: z.strictObject({ enabled: z.boolean() }),
	lock_branch: z.strictObject({ enabled: z.boolean() }),
	allow_fork_syncing: z.strictObject({ enabled: z.boolean() }),
});

/** A file attached to a release. */
export const releaseAsset = z.strictObject({
	url,
	browser_download_url: url,
	id: z.number().int(),
	node_id: z.string(),
	name: z.string(),
	label: z.string().nullable(),
	state: z.enum(["uploaded", "open"]),
	content_type: z.string(),
	size: count,
	download_count: count,
	created_at: timestamp,
	updated_at: timestamp,
	uploader: simpleUser.nullable(),
});

export const release = z.strictObject({
	url,
	html_url: url,
	assets_url: url,
	upload_url: url,
	tarball_url: url.nullable(),
	zipball_url: url.nullable(),
	id: z.number().int(),
	node_id: z.string(),
	tag_name: z.string(),
	target_commitish: z.string(),
	name: z.string().nullable(),
	body: z.string().nullable(),
	draft: z.boolean(),
	prerelease: z.boolean(),
	created_at: timestamp,
	published_at: timestamp.nullable(),
	author: simpleUser,
	assets: z.array(releaseAsset),
});

/** `POST …/releases/generate-notes`. */
export const releaseNotes = z.strictObject({
	name: z.string(),
	body: z.string(),
});

const pullSide = z.strictObject({
	label: z.string(),
	ref: z.string(),
	sha,
	user: simpleUser,
	repo: repository.nullable(),
});

/** A pull request as lists return it. */
export const pullRequestSimple = z.strictObject({
	url,
	id: z.number().int(),
	node_id: z.string(),
	html_url: url,
	diff_url: url,
	patch_url: url,
	issue_url: url,
	commits_url: url,
	review_comments_url: url,
	review_comment_url: url,
	comments_url: url,
	statuses_url: url,
	number: z.number().int().positive(),
	state: issueState,
	locked: z.boolean(),
	title: z.string(),
	user: simpleUser,
	body: z.string().nullable(),
	labels: z.array(label),
	milestone: milestone.nullable(),
	active_lock_reason: z.string().nullable(),
	created_at: timestamp,
	updated_at: timestamp,
	closed_at: timestamp.nullable(),
	merged_at: timestamp.nullable(),
	merge_commit_sha: sha.nullable(),
	assignee: simpleUser.nullable(),
	assignees: z.array(simpleUser),
	requested_reviewers: z.array(simpleUser),
	requested_teams: z.array(z.never()),
	head: pullSide,
	base: pullSide,
	_links: z.strictObject({
		self: href,
		html: href,
		issue: href,
		comments: href,
		review_comments: href,
		review_comment: href,
		commits: href,
		statuses: href,
	}),
	auto_merge: z.null(),
	draft: z.boolean(),
});

/** A single pull request: the list shape plus merge state and counts. */
export const pullRequest = z.strictObject({
	...pullRequestSimple.shape,
	merged: z.boolean(),
	mergeable: z.boolean().nullable(),
	rebaseable: z.boolean().nullable(),
	mergeable_state: z.string(),
	merged_by: simpleUser.nullable(),
	comments: count,
	review_comments: count,
	maintainer_can_modify: z.boolean(),
	commits: count,
	additions: count,
	deletions: count,
	changed_files: count,
});

export const mergeResult = z.strictObject({
	sha,
	merged: z.boolean(),
	message: z.string(),
});

/** `POST …/merge-upstream`: how a fork's branch caught up with its parent. */
export const mergeUpstreamResult = z.strictObject({
	message: z.string(),
	merge_type: z.enum(["merge", "fast-forward", "none"]),
	base_branch: z.string(),
});

const rate = z.strictObject({
	limit: count,
	used: count,
	remaining: count,
	reset: count,
});

export const rateLimitOverview = z.strictObject({
	resources: z.strictObject({
		core: rate,
		git: rate,
		/** Authenticated callers only: their mutating-request bucket. */
		core_write: rate.optional(),
		/** Authenticated callers only (GraphQL requires a token): query-cost points. */
		graphql: rate.optional(),
	}),
	rate,
});

export const gitRef = z.strictObject({
	ref: z.string(),
	url,
	object: z.strictObject({ sha, type: z.enum(["commit", "tag"]), url }),
});

export const gitCommit = z.strictObject({
	sha,
	url,
	html_url: url,
	author: gitIdentity,
	committer: gitIdentity,
	tree: z.strictObject({ sha, url }),
	message: z.string(),
	parents: z.array(parentRef),
	verification: commitVerification,
});

export const gitTree = z.strictObject({
	sha,
	url,
	tree: z.array(
		z.strictObject({
			path: z.string(),
			mode: z.string(),
			type: z.enum(["blob", "tree", "commit"]),
			sha,
			/** Blobs only. */
			size: count.optional(),
			/** Blobs and trees. */
			url: url.optional(),
		}),
	),
	truncated: z.boolean(),
});

export const blob = z.strictObject({
	sha,
	size: count,
	url,
	content: z.string(),
	encoding: z.literal("base64"),
});

const contentBase = {
	size: count,
	name: z.string(),
	path: z.string(),
	sha,
	url,
	git_url: url.nullable(),
	html_url: url.nullable(),
	download_url: url.nullable(),
	_links: z.strictObject({
		self: url,
		git: url.nullable(),
		html: url.nullable(),
	}),
};

/** An entry of a directory listing. */
const contentEntry = z.strictObject({
	...contentBase,
	type: z.enum(["file", "dir", "symlink", "submodule"]),
});

/** `GET …/contents/{path}`: a directory listing or one file, symlink or submodule. */
export const contents = z.union([
	z.array(contentEntry),
	/** The `object` media type's directory: its entries inline. */
	z.strictObject({
		...contentBase,
		type: z.literal("dir"),
		entries: z.array(contentEntry),
	}),
	z.discriminatedUnion("type", [
		z.strictObject({
			...contentBase,
			type: z.literal("file"),
			/** Base64 (60-column lines), or `""` with `none` past the inline cap. */
			content: z.string(),
			encoding: z.enum(["base64", "none"]),
		}),
		z.strictObject({
			...contentBase,
			type: z.literal("symlink"),
			target: z.string().nullable(),
		}),
		z.strictObject({
			...contentBase,
			type: z.literal("submodule"),
			submodule_git_url: url.nullable(),
		}),
	]),
]);

/** `PUT`/`DELETE …/contents/{path}`: the file written (`null` once deleted) and its commit. */
export const fileCommit = z.strictObject({
	content: z
		.strictObject({ ...contentBase, type: z.literal("file") })
		.nullable(),
	commit: gitCommit,
});

/** A notification thread (`GET /notifications`). */
export const notificationThread = z.strictObject({
	/** A string, as on GitHub. */
	id: z.string(),
	repository,
	subject: z.strictObject({
		title: z.string(),
		url,
		latest_comment_url: url,
		type: z.enum(["Discussion", "Issue", "PullRequest"]),
	}),
	reason: z.enum([
		"assign",
		"author",
		"comment",
		"manual",
		"mention",
		"review_requested",
		"state_change",
		"subscribed",
	]),
	unread: z.boolean(),
	updated_at: timestamp,
	last_read_at: timestamp.nullable(),
	url,
	subscription_url: url,
});

/** The caller's subscription to a notification thread. */
export const threadSubscription = z.strictObject({
	subscribed: z.boolean(),
	ignored: z.boolean(),
	reason: z.string().nullable(),
	created_at: timestamp,
	url,
	thread_url: url,
});

/** The caller's subscription to a repository (watching or ignoring it). */
export const repositorySubscription = z.strictObject({
	subscribed: z.boolean(),
	ignored: z.boolean(),
	reason: z.string().nullable(),
	created_at: timestamp,
	url,
	repository_url: url,
});

/** `POST …/git/blobs`. */
export const createdBlob = z.strictObject({ sha, url });

/** An annotated tag object (`GET`/`POST …/git/tags`). */
export const gitTag = z.strictObject({
	sha,
	url,
	tag: z.string(),
	message: z.string(),
	tagger: gitIdentity,
	object: z.strictObject({
		sha,
		type: z.enum(["commit", "tree", "blob", "tag"]),
		url,
	}),
	verification: commitVerification,
});

/** A GPG key (`POST /user/gpg_keys` and its reads), GitHub's shape. */
export const gpgKey = z.strictObject({
	id: z.number().int(),
	primary_key_id: z.number().int().nullable(),
	key_id: z.string(),
	raw_key: z.string().nullable(),
	public_key: z.string(),
	emails: z.array(z.strictObject({ email: z.string(), verified: z.boolean() })),
	subkeys: z.array(
		z.strictObject({
			id: z.number().int(),
			primary_key_id: z.number().int().nullable(),
			key_id: z.string(),
			public_key: z.string(),
			emails: z.array(
				z.strictObject({ email: z.string(), verified: z.boolean() }),
			),
			subkeys: z.array(z.unknown()),
			can_sign: z.boolean(),
			can_encrypt: z.boolean(),
			can_certify: z.boolean(),
			can_authenticate: z.boolean(),
			created_at: timestamp,
			expires_at: timestamp.nullable(),
		}),
	),
	can_sign: z.boolean(),
	can_encrypt: z.boolean(),
	can_certify: z.boolean(),
	can_authenticate: z.boolean(),
	created_at: timestamp,
	expires_at: timestamp.nullable(),
	revoked: z.boolean(),
});

/** An SSH signing key (`POST /user/ssh_signing_keys` and its reads). */
export const sshSigningKey = z.strictObject({
	id: z.number().int(),
	key: z.string(),
	title: z.string(),
	created_at: timestamp,
});

/** One file in a gist's files map. */
export const gistFile = z.strictObject({
	filename: z.string(),
	type: z.string(),
	language: z.string().nullable(),
	raw_url: url,
	size: count,
	truncated: z.boolean().optional(),
	content: z.string().optional(),
});

const gistFiles = z.record(z.string(), gistFile);

/** A gist as lists return it (`GET /gists`, `GET /users/{username}/gists`). */
export const gistSimple = z.strictObject({
	url,
	forks_url: url,
	commits_url: url,
	id: z.string().regex(/^[0-9a-f]{32}$/),
	node_id: z.string(),
	git_pull_url: url,
	git_push_url: url,
	html_url: url,
	files: gistFiles,
	public: z.boolean(),
	created_at: timestamp,
	updated_at: timestamp,
	description: z.string().nullable(),
	comments: count,
	comments_url: url,
	owner: simpleUser,
	user: simpleUser,
	truncated: z.boolean(),
});

/** A single gist: the list shape plus the gist it was forked from. */
export const gist = z.strictObject({
	...gistSimple.shape,
	fork_of: gistSimple.nullable(),
});

/** One revision in a gist's history (`GET /gists/{gist_id}/commits`). */
export const gistCommit = z.strictObject({
	url,
	version: z.string(),
	user: simpleUser.nullable(),
	change_status: z.strictObject({
		total: count,
		additions: count,
		deletions: count,
	}),
	committed_at: timestamp,
});

/** A comment on a gist (`GET /gists/{gist_id}/comments`). */
export const gistComment = z.strictObject({
	id: z.number().int(),
	node_id: z.string(),
	url,
	body: z.string(),
	user: simpleUser,
	created_at: timestamp,
	updated_at: timestamp,
	author_association: z.enum(["OWNER", "COLLABORATOR", "NONE"]),
});
