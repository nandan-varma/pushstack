/**
 * GitHub's JSON shapes (snake_case, ISO-8601 timestamps) for what PushStack
 * stores. Fields PushStack has no equivalent for are omitted, never renamed.
 */
import type { resources } from "@pushstack/api-contract";
import type { CommitInfo } from "git-fs-s3/ops";
import type { z } from "zod";
import type {
	Organization,
	OrgMembership,
	Repository,
	Team,
} from "#/db/app-schema";
import {
	type CheckRunState,
	suiteConclusion,
	suiteStatus,
} from "#/lib/check-rollup";
import { isMarkdownFile } from "#/lib/file-preview";
import { getCloneUrl, getGitBaseUrl } from "#/lib/git-utils";
import { DEFAULT_LABELS, type LabelView } from "#/lib/labels";
import { detectLanguage, getMimeType } from "#/lib/language-detection";
import { emptyReactionRollup, type ReactionRollup } from "#/lib/reactions";
import type { TimelineEntry } from "#/lib/timeline-types";
import type {
	CheckRunRow,
	CheckSuiteRow,
	CommitStatusRow,
} from "../check-store";
import { restVerification, type Verification } from "../commit-verification";
import type { GistCommit, GistFile } from "../gist-git";
import type { GistCommentWithAuthor, GistRowWithOwner } from "../gist-store";
import {
	encodeGlobalNodeId,
	encodeNodeId,
	encodeReactionNodeId,
} from "../graphql/node-id";
import type { MilestoneView } from "../milestone-store";
import type { ReactionSubject, ReactionWithUser } from "../reaction-store";
import type { PublicUser } from "../repository-lookup";
import type { PullRequest, ThreadKind } from "../thread-store";
import { apiUrl, encodePath, htmlUrl, isoTimestamp } from "./http";

/** A GitHub resource shape from `@pushstack/api-contract`, as serialized. */
export type Shape<K extends keyof typeof resources> = z.output<
	(typeof resources)[K]
>;

export type RepoRole =
	| "owner"
	| "admin"
	| "maintain"
	| "write"
	| "triage"
	| "read"
	| "anonymous";

export function simpleUser(user: PublicUser): Shape<"simpleUser"> {
	return {
		login: user.username,
		id: user.apiId,
		node_id: encodeNodeId("User", user.apiId),
		avatar_url: user.image,
		url: apiUrl(`/users/${user.username}`),
		html_url: htmlUrl(`/${user.username}`),
		type: "User" as const,
		site_admin: false,
	};
}

export function simpleOrganization(
	organization: Organization,
): Shape<"simpleOrganization"> {
	return {
		login: organization.login,
		id: organization.id,
		url: apiUrl(`/orgs/${organization.login}`),
		html_url: htmlUrl(`/orgs/${organization.login}`),
		description: organization.description,
	};
}

/** GitHub's team object: its parent one level, counts and organization. */
export interface TeamShapeInput {
	team: Team;
	organization: Organization;
	counts: { members: number; repos: number };
	parent: { team: Team; counts: { members: number; repos: number } } | null;
}

export function team(value: TeamShapeInput): Shape<"team"> {
	const fields = (row: Team, counts: { members: number; repos: number }) => {
		const { organization } = value;
		const url = apiUrl(`/orgs/${organization.login}/teams/${row.slug}`);
		return {
			id: row.id,
			node_id: encodeNodeId("Team", row.id),
			url,
			html_url: htmlUrl(`/orgs/${organization.login}/teams/${row.slug}`),
			name: row.name,
			slug: row.slug,
			description: row.description,
			privacy: row.privacy,
			notification_setting: "notifications_enabled" as const,
			// The team's default repository permission: PushStack grants per repository.
			permission: "pull" as const,
			members_url: `${url}/members{/member}`,
			repositories_url: `${url}/repos`,
			members_count: counts.members,
			repos_count: counts.repos,
			created_at: isoTimestamp(row.createdAt),
			updated_at: isoTimestamp(row.updatedAt),
			organization: simpleOrganization(organization),
		};
	};
	return {
		...fields(value.team, value.counts),
		parent: value.parent
			? fields(value.parent.team, value.parent.counts)
			: null,
	};
}

export function teamMembership(
	organization: Organization,
	team: Team,
	username: string,
	role: "member" | "maintainer",
): Shape<"teamMembership"> {
	return {
		url: apiUrl(
			`/orgs/${organization.login}/teams/${team.slug}/memberships/${username}`,
		),
		role,
		state: "active",
	};
}

/** `GET /orgs/{org}`: the pinned key set, with untracked values fixed. */
export function organization(
	org: Organization,
	options: { publicRepos: number },
): Shape<"organization"> {
	const url = apiUrl(`/orgs/${org.login}`);
	return {
		login: org.login,
		id: org.id,
		node_id: encodeNodeId("Organization", org.id),
		url,
		repos_url: `${url}/repos`,
		events_url: `${url}/events`,
		hooks_url: `${url}/hooks`,
		issues_url: `${url}/issues`,
		members_url: `${url}/members{/member}`,
		public_members_url: `${url}/public_members{/member}`,
		avatar_url: null,
		description: org.description,
		name: org.name,
		company: null,
		blog: org.blog,
		location: org.location,
		email: org.email,
		twitter_username: org.twitterUsername,
		is_verified: false,
		has_organization_projects: true,
		has_repository_projects: true,
		public_repos: options.publicRepos,
		public_gists: 0,
		followers: 0,
		following: 0,
		html_url: htmlUrl(`/${org.login}`),
		created_at: isoTimestamp(org.createdAt),
		updated_at: isoTimestamp(org.updatedAt),
		archived_at: null,
		type: "Organization",
	};
}

export function organizationMembership(
	membership: OrgMembership,
	organization: Organization,
	user: PublicUser,
): Shape<"organizationMembership"> {
	return {
		url: apiUrl(`/orgs/${organization.login}/memberships/${user.username}`),
		state: membership.state,
		role: membership.role,
		organization_url: apiUrl(`/orgs/${organization.login}`),
		organization: simpleOrganization(organization),
		user: simpleUser(user),
	};
}

export function publicUser(
	user: PublicUser & { createdAt: Date; updatedAt: Date },
	counts: { publicRepos: number; followers: number; following: number },
): Shape<"publicUser"> {
	return {
		...simpleUser(user),
		name: user.name,
		email: null,
		public_repos: counts.publicRepos,
		followers: counts.followers,
		following: counts.following,
		created_at: isoTimestamp(user.createdAt),
		updated_at: isoTimestamp(user.updatedAt),
	};
}

function permissionsFor(role: RepoRole) {
	return {
		admin: role === "owner" || role === "admin",
		push: role === "owner" || role === "admin" || role === "write",
		pull: true,
	};
}

export function repository(
	repo: Repository & { owner: PublicUser },
	options: {
		stars: number;
		openIssues: number;
		/** Forks the viewer can read (see readableForkCounts). */
		forksCount: number;
		role?: RepoRole;
		/** People watching: only the single-repository resource carries it. */
		subscribers?: number;
	},
): Shape<"repository"> {
	const fullName = `${repo.owner.username}/${repo.name}`;
	return {
		id: repo.id,
		node_id: encodeNodeId("Repository", repo.id),
		name: repo.name,
		full_name: fullName,
		private: repo.visibility === "private",
		owner: {
			...simpleUser(repo.owner),
			type: repo.owner.kind === "organization" ? "Organization" : "User",
		},
		html_url: htmlUrl(`/${repo.owner.username}/${repo.name}`),
		description: repo.description,
		fork: repo.isFork,
		homepage: repo.homepage,
		topics: repo.topics,
		is_template: repo.isTemplate,
		has_issues: repo.hasIssues,
		has_wiki: repo.hasWiki,
		has_projects: repo.hasProjects,
		has_discussions: repo.hasDiscussions,
		allow_merge_commit: repo.allowMergeCommit,
		allow_squash_merge: repo.allowSquashMerge,
		allow_rebase_merge: repo.allowRebaseMerge,
		url: apiUrl(`/repos/${fullName}`),
		clone_url: getCloneUrl(repo.owner.username, repo.name),
		created_at: isoTimestamp(repo.createdAt),
		updated_at: isoTimestamp(repo.updatedAt),
		default_branch: repo.defaultBranch,
		visibility: repo.visibility,
		archived: repo.archived,
		disabled: false,
		stargazers_count: options.stars,
		watchers_count: options.stars,
		watchers: options.stars,
		...(options.subscribers !== undefined && {
			subscribers_count: options.subscribers,
		}),
		forks_count: options.forksCount,
		open_issues_count: options.openIssues,
		...(options.role && { permissions: permissionsFor(options.role) }),
	};
}

export function commitRef(repo: { fullName: string }, sha: string) {
	return { sha, url: apiUrl(`/repos/${repo.fullName}/commits/${sha}`) };
}

export function branchHtmlUrl(fullName: string, branch: string) {
	return htmlUrl(`/${fullName}/tree/${encodePath(branch)}`);
}

/** GitHub's milestone shape. */
export function milestone(
	repo: { fullName: string },
	value: MilestoneView,
): Shape<"milestone"> {
	const url = apiUrl(`/repos/${repo.fullName}/milestones/${value.number}`);
	return {
		url,
		html_url: htmlUrl(`/${repo.fullName}/milestone/${value.number}`),
		labels_url: `${url}/labels`,
		id: value.id,
		node_id: encodeNodeId("Milestone", value.id),
		number: value.number,
		state: value.state,
		title: value.title,
		description: value.description,
		creator: value.creator ? simpleUser(value.creator) : null,
		open_issues: value.openIssues,
		closed_issues: value.closedIssues,
		created_at: isoTimestamp(value.createdAt),
		updated_at: isoTimestamp(value.updatedAt),
		closed_at: value.closedAt ? isoTimestamp(value.closedAt) : null,
		due_on: value.dueOn ? isoTimestamp(value.dueOn) : null,
	};
}

export function label(
	repo: { fullName: string },
	value: LabelView,
): Shape<"label"> {
	return {
		id: value.id,
		url: apiUrl(
			`/repos/${repo.fullName}/labels/${encodeURIComponent(value.name)}`,
		),
		name: value.name,
		color: value.color,
		default: DEFAULT_LABELS.some(
			(d) => d.name.toLowerCase() === value.name.toLowerCase(),
		),
		description: value.description,
	};
}

export interface ReleaseAssetShapeInput {
	id: number;
	name: string;
	label: string | null;
	state: "open" | "finishing" | "uploaded";
	contentType: string;
	size: number;
	downloadCount: number;
	createdAt: Date;
	updatedAt: Date;
	uploader: PublicUser | null;
}

export function releaseAsset(
	repo: { id: number; fullName: string },
	tagName: string,
	asset: ReleaseAssetShapeInput,
): Shape<"releaseAsset"> {
	return {
		url: apiUrl(`/repos/${repo.fullName}/releases/assets/${asset.id}`),
		browser_download_url: htmlUrl(
			`/${repo.fullName}/releases/download/${encodePath(tagName)}/${encodeURIComponent(asset.name)}`,
		),
		id: asset.id,
		node_id: encodeGlobalNodeId("ReleaseAsset", repo.id, asset.id),
		name: asset.name,
		label: asset.label,
		state: asset.state === "uploaded" ? "uploaded" : "open",
		content_type: asset.contentType,
		size: asset.size,
		download_count: asset.downloadCount,
		created_at: isoTimestamp(asset.createdAt),
		updated_at: isoTimestamp(asset.updatedAt),
		uploader: asset.uploader ? simpleUser(asset.uploader) : null,
	};
}

export interface ReleaseShapeInput {
	id: number;
	tagName: string;
	targetCommitish: string;
	name: string | null;
	body: string | null;
	draft: boolean;
	prerelease: boolean;
	createdAt: Date;
	publishedAt: Date | null;
	author: PublicUser;
	assets: ReleaseAssetShapeInput[];
}

export function release(
	repo: { id: number; fullName: string },
	value: ReleaseShapeInput,
): Shape<"release"> {
	const api = `/repos/${repo.fullName}/releases/${value.id}`;
	return {
		url: apiUrl(api),
		html_url: htmlUrl(
			`/${repo.fullName}/releases/tag/${encodePath(value.tagName)}`,
		),
		assets_url: apiUrl(`${api}/assets`),
		upload_url: `${apiUrl(`${api}/assets`)}{?name,label}`,
		tarball_url: apiUrl(
			`/repos/${repo.fullName}/tarball/${encodePath(value.tagName)}`,
		),
		zipball_url: apiUrl(
			`/repos/${repo.fullName}/zipball/${encodePath(value.tagName)}`,
		),
		id: value.id,
		node_id: encodeGlobalNodeId("Release", repo.id, value.id),
		tag_name: value.tagName,
		target_commitish: value.targetCommitish,
		name: value.name,
		body: value.body,
		draft: value.draft,
		prerelease: value.prerelease,
		created_at: isoTimestamp(value.createdAt),
		published_at: value.publishedAt ? isoTimestamp(value.publishedAt) : null,
		author: simpleUser(value.author),
		assets: value.assets.map((asset) =>
			releaseAsset(repo, value.tagName, asset),
		),
	};
}

export interface IssueShapeInput {
	fullName: string;
	kind: ThreadKind;
	id: number;
	number: number;
	title: string;
	body: string | null;
	state: "open" | "closed";
	createdAt: Date;
	updatedAt: Date;
	closedAt: Date | null;
	stateReason: "completed" | "not_planned" | "reopened" | null;
	/** Single-issue GET only: who closed it (`null` when open or unknown). */
	closedBy?: PublicUser | null;
	/** Only pull requests have one (`null` for issues). */
	mergedAt: Date | null;
	author: PublicUser;
	labels: LabelView[];
	assignees: PublicUser[];
	milestone: MilestoneView | null;
	commentsCount: number;
	reactions: ReactionRollup;
}

/** GitHub's `reactions` rollup; `url` lists the subject's reactions. */
export function reactionRollup(
	url: string,
	counts: ReactionRollup,
): Shape<"reactionRollup"> {
	return {
		url,
		total_count: counts.total_count,
		"+1": counts["+1"],
		"-1": counts["-1"],
		laugh: counts.laugh,
		confused: counts.confused,
		heart: counts.heart,
		hooray: counts.hooray,
		rocket: counts.rocket,
		eyes: counts.eyes,
	};
}

/** GitHub's reaction `node_id`: the new form's `REA_` tuple, with its subject. */
export function reaction(
	repositoryId: number,
	subject: ReactionSubject,
	value: ReactionWithUser,
): Shape<"reaction"> {
	return {
		id: value.id,
		node_id: encodeReactionNodeId(repositoryId, subject, value.id),
		user: simpleUser(value.user),
		content: value.content,
		created_at: isoTimestamp(value.createdAt),
	};
}

/**
 * GitHub's issue shape. A pull request is returned by the issues endpoints too
 * (GitHub does the same), carrying a `pull_request` object; its web and diff
 * URLs point at the pull request page.
 */
export function issue(input: IssueShapeInput): Shape<"issue"> {
	const { fullName, kind, number } = input;
	const webPath = kind === "issue" ? "issues" : "pull";
	return {
		id: input.id,
		url: apiUrl(`/repos/${fullName}/issues/${number}`),
		repository_url: apiUrl(`/repos/${fullName}`),
		labels_url: apiUrl(`/repos/${fullName}/issues/${number}/labels{/name}`),
		comments_url: apiUrl(`/repos/${fullName}/issues/${number}/comments`),
		events_url: apiUrl(`/repos/${fullName}/issues/${number}/events`),
		html_url: htmlUrl(`/${fullName}/${webPath}/${number}`),
		number,
		state: input.state,
		title: input.title,
		body: input.body,
		user: simpleUser(input.author),
		labels: input.labels.map((value) => label({ fullName }, value)),
		assignees: input.assignees.map(simpleUser),
		assignee: input.assignees[0] ? simpleUser(input.assignees[0]) : null,
		locked: false,
		active_lock_reason: null,
		comments: input.commentsCount,
		milestone: input.milestone
			? milestone({ fullName }, input.milestone)
			: null,
		created_at: isoTimestamp(input.createdAt),
		updated_at: isoTimestamp(input.updatedAt),
		closed_at: input.closedAt ? isoTimestamp(input.closedAt) : null,
		state_reason: input.stateReason,
		reactions: reactionRollup(
			apiUrl(`/repos/${fullName}/issues/${number}/reactions`),
			input.reactions,
		),
		...(input.closedBy !== undefined && {
			closed_by: input.closedBy ? simpleUser(input.closedBy) : null,
		}),
		...(kind === "pull_request" && {
			pull_request: {
				url: apiUrl(`/repos/${fullName}/pulls/${number}`),
				html_url: htmlUrl(`/${fullName}/pull/${number}`),
				diff_url: htmlUrl(`/${fullName}/pull/${number}.diff`),
				patch_url: htmlUrl(`/${fullName}/pull/${number}.patch`),
				merged_at: input.mergedAt ? isoTimestamp(input.mergedAt) : null,
			},
		}),
	};
}

export interface CommentShapeInput {
	fullName: string;
	/** The repository's row id: a comment's `node_id` names it. */
	repoId: number;
	kind: ThreadKind;
	number: number;
	comment: { id: number; body: string; createdAt: Date; updatedAt: Date };
	author: PublicUser;
	reactions: ReactionRollup;
}

export function issueComment(input: CommentShapeInput): Shape<"issueComment"> {
	const { fullName, kind, number } = input;
	const webPath = kind === "issue" ? "issues" : "pull";
	return {
		id: input.comment.id,
		node_id: encodeGlobalNodeId("IssueComment", input.repoId, input.comment.id),
		url: apiUrl(`/repos/${fullName}/issues/comments/${input.comment.id}`),
		html_url: htmlUrl(
			`/${fullName}/${webPath}/${number}#issuecomment-${input.comment.id}`,
		),
		issue_url: apiUrl(`/repos/${fullName}/issues/${number}`),
		user: simpleUser(input.author),
		created_at: isoTimestamp(input.comment.createdAt),
		updated_at: isoTimestamp(input.comment.updatedAt),
		body: input.comment.body,
		reactions: reactionRollup(
			apiUrl(
				`/repos/${fullName}/issues/comments/${input.comment.id}/reactions`,
			),
			input.reactions,
		),
	};
}

export interface CommitCommentShapeInput {
	fullName: string;
	comment: {
		id: number;
		commitSha: string;
		body: string;
		path: string | null;
		position: number | null;
		line: number | null;
		createdAt: Date;
		updatedAt: Date;
	};
	author: PublicUser;
}

export function commitComment(
	input: CommitCommentShapeInput,
): Shape<"commitComment"> {
	const { fullName, comment } = input;
	return {
		id: comment.id,
		url: apiUrl(`/repos/${fullName}/comments/${comment.id}`),
		html_url: htmlUrl(
			`/${fullName}/commit/${comment.commitSha}#commitcomment-${comment.id}`,
		),
		body: comment.body,
		path: comment.path,
		position: comment.position,
		line: comment.line,
		commit_id: comment.commitSha,
		user: simpleUser(input.author),
		created_at: isoTimestamp(comment.createdAt),
		updated_at: isoTimestamp(comment.updatedAt),
		reactions: reactionRollup(
			apiUrl(`/repos/${fullName}/comments/${comment.id}/reactions`),
			emptyReactionRollup(),
		),
	};
}

export function minimalRepository(
	repo: Repository & { owner: PublicUser },
): Shape<"minimalRepository"> {
	const fullName = `${repo.owner.username}/${repo.name}`;
	return {
		id: repo.id,
		node_id: encodeNodeId("Repository", repo.id),
		name: repo.name,
		full_name: fullName,
		owner: simpleUser(repo.owner),
		private: repo.visibility === "private",
		html_url: htmlUrl(`/${fullName}`),
		description: repo.description,
		fork: false,
		url: apiUrl(`/repos/${fullName}`),
	};
}

type StatusRow = CommitStatusRow & { creator: PublicUser };

export function commitStatus(
	fullName: string,
	row: StatusRow,
): Shape<"commitStatus"> {
	return {
		url: apiUrl(`/repos/${fullName}/statuses/${row.sha}`),
		avatar_url: row.creator.image,
		id: row.id,
		state: row.state,
		description: row.description,
		target_url: row.targetUrl,
		context: row.context,
		created_at: isoTimestamp(row.createdAt),
		updated_at: isoTimestamp(row.createdAt),
		creator: simpleUser(row.creator),
	};
}

export function simpleCommitStatus(
	fullName: string,
	row: StatusRow,
): Shape<"simpleCommitStatus"> {
	return {
		description: row.description,
		id: row.id,
		state: row.state,
		context: row.context,
		target_url: row.targetUrl,
		required: null,
		avatar_url: row.creator.image,
		url: apiUrl(`/repos/${fullName}/statuses/${row.sha}`),
		created_at: isoTimestamp(row.createdAt),
		updated_at: isoTimestamp(row.createdAt),
	};
}

export function checkRun(
	fullName: string,
	row: CheckRunRow,
): Shape<"checkRun"> {
	return {
		id: row.id,
		head_sha: row.headSha,
		external_id: row.externalId,
		url: apiUrl(`/repos/${fullName}/check-runs/${row.id}`),
		html_url: htmlUrl(`/${fullName}/commit/${row.headSha}`),
		details_url: row.detailsUrl,
		status: row.status,
		conclusion: row.conclusion,
		started_at: row.startedAt ? isoTimestamp(row.startedAt) : null,
		completed_at: row.completedAt ? isoTimestamp(row.completedAt) : null,
		output: {
			title: row.outputTitle,
			summary: row.outputSummary,
			text: row.outputText,
			annotations_count: 0,
		},
		name: row.name,
		check_suite: { id: row.suiteId },
	};
}

export function checkSuite(
	repo: Repository & { owner: PublicUser },
	suite: CheckSuiteRow,
	runs: CheckRunState[],
	latestRunsCount: number,
): Shape<"checkSuite"> {
	const fullName = `${repo.owner.username}/${repo.name}`;
	const status = suiteStatus(runs);
	return {
		id: suite.id,
		head_branch: suite.headBranch,
		head_sha: suite.headSha,
		status,
		conclusion: suiteConclusion(runs),
		url: apiUrl(`/repos/${fullName}/check-suites/${suite.id}`),
		created_at: isoTimestamp(suite.createdAt),
		updated_at: isoTimestamp(suite.updatedAt),
		latest_check_runs_count: latestRunsCount,
		check_runs_url: apiUrl(
			`/repos/${fullName}/check-suites/${suite.id}/check-runs`,
		),
		repository: minimalRepository(repo),
	};
}

/** A thread a cross-reference points at, serialized once per timeline page. */
export interface TimelineContext {
	fullName: string;
	/** The serialized thread (`issue`) each `#N` names, for `source` objects. */
	threadByNumber: Map<number, Shape<"issue">>;
	/** Users named by `review_requested` events, by lower-cased username. */
	reviewers: Map<string, PublicUser>;
}

/**
 * GitHub's timeline event (`IssueEvent`) shape. Fields the stored event has no
 * equivalent for are `null` (or, for an `assigned` event's assignee, a partial
 * user: PushStack records the username and name, not the whole account).
 * `reviewed` has no issue-event shape: the timeline serves it as its own
 * item ({@link reviewedItem}), so here it is `null`.
 */
export function timelineEvent(
	entry: TimelineEntry,
	ctx: TimelineContext,
): Shape<"issueEvent"> | null {
	const commitUrl = (sha: string) =>
		apiUrl(`/repos/${ctx.fullName}/commits/${sha}`);
	const base = {
		id: entry.id,
		url: apiUrl(`/repos/${ctx.fullName}/issues/events/${entry.id}`),
		actor: simpleUser(entry.actor),
		created_at: isoTimestamp(entry.createdAt),
		commit_id: null as string | null,
		commit_url: null as string | null,
		performed_via_github_app: null,
	};
	switch (entry.event) {
		case "closed":
			return {
				...base,
				event: entry.event,
				commit_id: entry.commitSha ?? null,
				commit_url: entry.commitSha ? commitUrl(entry.commitSha) : null,
				state_reason: entry.stateReason ?? "completed",
			};
		case "reopened":
			return { ...base, event: entry.event, state_reason: "reopened" };
		case "merged":
			return {
				...base,
				event: entry.event,
				commit_id: entry.commitSha,
				commit_url: commitUrl(entry.commitSha),
				state_reason: null,
			};
		case "referenced":
			return {
				...base,
				event: entry.event,
				commit_id: entry.commitSha,
				commit_url: commitUrl(entry.commitSha),
			};
		case "cross-referenced":
			// GitHub's issue event can name only an issue or a pull request source.
			if (entry.source.kind === "discussion") return null;
			return {
				...base,
				event: entry.event,
				source: {
					type: entry.source.kind,
					issue: ctx.threadByNumber.get(entry.source.number) ?? null,
				},
			};
		case "head_ref_deleted":
		case "ready_for_review":
		case "convert_to_draft":
			return { ...base, event: entry.event };
		case "renamed":
			return {
				...base,
				event: entry.event,
				rename: { from: entry.from, to: entry.to },
			};
		case "labeled":
		case "unlabeled":
			return {
				...base,
				event: entry.event,
				label: { name: entry.label.name, color: entry.label.color },
			};
		case "milestoned":
		case "demilestoned":
			return {
				...base,
				event: entry.event,
				milestone: { title: entry.milestone.title },
			};
		case "assigned":
		case "unassigned":
			return {
				...base,
				event: entry.event,
				assignee: {
					login: entry.assignee.username,
					name: entry.assignee.name,
					type: "User" as const,
				},
			};
		case "review_requested":
		case "review_request_removed": {
			const reviewer = ctx.reviewers.get(entry.reviewer.username.toLowerCase());
			if (!reviewer) return null;
			return {
				...base,
				event: entry.event,
				review_requester: simpleUser(entry.actor),
				requested_reviewer: simpleUser(reviewer),
			};
		}
		case "converted_to_discussion":
		case "converted_to_issue":
		case "reviewed":
			return null;
	}
}

type Identity = CommitInfo["commit"]["author"];

/**
 * Web-UI commits are stamped with the account's sign-in email, which must
 * never leave the server, so every identity gets one noreply placeholder.
 */
export const gitIdentity = ({
	name,
	timestamp,
}: Identity): Shape<"gitIdentity"> => ({
	name,
	email: `noreply@${new URL(getGitBaseUrl()).host}`,
	date: isoTimestamp(new Date(timestamp * 1000)),
});

/**
 * `commentCount` is the commit's commit-comment count (`comment_count`);
 * callers look counts up with `commit-comment-store.ts`'s
 * `commitCommentCounts`. `verification` is the signature verdict from
 * `commit-verification.ts`'s `verifyCommits` batch.
 */
export function commitObject(
	repo: { id: number; fullName: string },
	info: CommitInfo,
	commentCount: number,
	verification: Verification,
): Shape<"commit"> {
	const { commit, oid } = info;
	const { fullName } = repo;
	const url = apiUrl(`/repos/${fullName}/commits/${oid}`);
	return {
		sha: oid,
		node_id: encodeGlobalNodeId("Commit", repo.id, oid),
		commit: {
			url,
			author: gitIdentity(commit.author),
			committer: gitIdentity(commit.committer),
			message: commitMessage(commit.message),
			tree: {
				sha: commit.tree,
				url: apiUrl(`/repos/${fullName}/git/trees/${commit.tree}`),
			},
			comment_count: commentCount,
		},
		url,
		html_url: htmlUrl(`/${fullName}/commit/${oid}`),
		comments_url: apiUrl(`/repos/${fullName}/commits/${oid}/comments`),
		// Commits aren't linked to accounts by email (yet).
		author: null,
		committer: null,
		parents: commit.parent.map((sha) => ({
			sha,
			url: apiUrl(`/repos/${fullName}/commits/${sha}`),
			html_url: htmlUrl(`/${fullName}/commit/${sha}`),
		})),
		verification: restVerification(verification),
	};
}

export interface PullShapeInput {
	assignees: PublicUser[];
	requestedReviewers: PublicUser[];
	repo: Repository & { owner: PublicUser };
	repoShape: Shape<"repository">;
	row: PullRequest;
	author: PublicUser;
	labels: LabelView[];
	milestone: MilestoneView | null;
	commentsCount: number;
	headSha: string;
	baseSha: string;
	/**
	 * A head from a fork: its owner, and its repository as the viewer may see
	 * it (null when deleted or unreadable). Absent for a branch of `repo`.
	 */
	head?: {
		user: PublicUser;
		repoShape: Shape<"repository"> | null;
	};
	/** Present on a single pull request (GitHub omits these from lists). */
	detail?: {
		mergedBy: PublicUser | null;
		reviewComments: number;
		commits: number;
		additions: number;
		deletions: number;
		changedFiles: number;
		/** GitHub's `rebaseable`: whether a rebase merge would apply, or null. */
		rebaseable: boolean | null;
		/** GitHub's `mergeable_state`, lowercase. */
		mergeableState: string;
	};
}

export function pullRequest(
	input: PullShapeInput,
): Shape<"pullRequestSimple"> | Shape<"pullRequest"> {
	const { repo, row } = input;
	const fullName = `${repo.owner.username}/${repo.name}`;
	const number = row.number;
	const url = apiUrl(`/repos/${fullName}/pulls/${number}`);
	const web = htmlUrl(`/${fullName}/pull/${number}`);
	const side = (ref: string, sha: string) => ({
		label: `${repo.owner.username}:${ref}`,
		ref,
		sha,
		user: simpleUser(repo.owner),
		repo: input.repoShape,
	});
	const merged = row.status === "merged";
	const closedAt =
		row.status === "open"
			? null
			: (row.closedAt ?? row.mergedAt ?? row.updatedAt);
	const detail = input.detail;
	const simple: Shape<"pullRequestSimple"> = {
		url,
		id: row.id,
		node_id: encodeNodeId("PullRequest", row.id),
		html_url: web,
		diff_url: `${web}.diff`,
		patch_url: `${web}.patch`,
		issue_url: apiUrl(`/repos/${fullName}/issues/${number}`),
		commits_url: `${url}/commits`,
		review_comments_url: `${url}/comments`,
		review_comment_url: apiUrl(`/repos/${fullName}/pulls/comments{/number}`),
		comments_url: apiUrl(`/repos/${fullName}/issues/${number}/comments`),
		statuses_url: apiUrl(`/repos/${fullName}/statuses/${input.headSha}`),
		number,
		state: row.status === "open" ? "open" : "closed",
		locked: false,
		title: row.title,
		user: simpleUser(input.author),
		body: row.body,
		labels: input.labels.map((value) => label({ fullName }, value)),
		milestone: input.milestone
			? milestone({ fullName }, input.milestone)
			: null,
		active_lock_reason: null,
		created_at: isoTimestamp(row.createdAt),
		updated_at: isoTimestamp(row.updatedAt),
		closed_at: closedAt ? isoTimestamp(closedAt) : null,
		merged_at: row.mergedAt ? isoTimestamp(row.mergedAt) : null,
		merge_commit_sha: row.mergeCommitSha,
		assignee: input.assignees[0] ? simpleUser(input.assignees[0]) : null,
		assignees: input.assignees.map(simpleUser),
		requested_reviewers: input.requestedReviewers.map(simpleUser),
		requested_teams: [],
		head: input.head
			? {
					label: `${row.headOwner ?? input.head.user.username}:${row.sourceBranch}`,
					ref: row.sourceBranch,
					sha: input.headSha,
					user: simpleUser(input.head.user),
					repo: input.head.repoShape,
				}
			: side(row.sourceBranch, input.headSha),
		base: side(row.targetBranch, input.baseSha),
		_links: {
			self: { href: url },
			html: { href: web },
			issue: { href: apiUrl(`/repos/${fullName}/issues/${number}`) },
			comments: {
				href: apiUrl(`/repos/${fullName}/issues/${number}/comments`),
			},
			review_comments: { href: `${url}/comments` },
			review_comment: {
				href: apiUrl(`/repos/${fullName}/pulls/comments{/number}`),
			},
			commits: { href: `${url}/commits` },
			statuses: {
				href: apiUrl(`/repos/${fullName}/statuses/${input.headSha}`),
			},
		},
		auto_merge: null,
		draft: row.isDraft,
	};
	if (!detail) return simple;
	return {
		...simple,
		merged,
		// Conflicts aren't pre-computed: an open pull request's mergeability
		// is "not yet known", which GitHub also reports while it computes.
		mergeable: merged ? false : null,
		rebaseable: detail.rebaseable,
		mergeable_state: row.isDraft ? "draft" : detail.mergeableState,
		merged_by: detail.mergedBy ? simpleUser(detail.mergedBy) : null,
		comments: input.commentsCount,
		review_comments: detail.reviewComments,
		maintainer_can_modify: false,
		commits: detail.commits,
		additions: detail.additions,
		deletions: detail.deletions,
		changed_files: detail.changedFiles,
	};
}

/** A submitted review as GitHub's `reviewed` timeline item. */
export function reviewedItem(input: {
	fullName: string;
	number: number;
	review: {
		id: number;
		state: string;
		body: string | null;
		commitSha: string | null;
		submittedAt: Date | null;
		author: PublicUser;
	};
	association: Shape<"reviewedItem">["author_association"];
}): Shape<"reviewedItem"> {
	const { fullName, number, review } = input;
	if (review.state === "pending" || !review.submittedAt) {
		throw new Error(`Review ${review.id} is not submitted`);
	}
	const html = htmlUrl(
		`/${fullName}/pull/${number}#pullrequestreview-${review.id}`,
	);
	const pullRequestUrl = apiUrl(`/repos/${fullName}/pulls/${number}`);
	return {
		event: "reviewed",
		id: review.id,
		user: simpleUser(review.author),
		body: review.body,
		state: review.state as Shape<"reviewedItem">["state"],
		html_url: html,
		pull_request_url: pullRequestUrl,
		author_association: input.association,
		_links: { html: { href: html }, pull_request: { href: pullRequestUrl } },
		submitted_at: isoTimestamp(review.submittedAt),
		commit_id: review.commitSha,
	};
}

/** A commit message as GitHub serves it: without git's trailing newline. */
export function commitMessage(raw: string): string {
	return raw.endsWith("\n") ? raw.slice(0, -1) : raw;
}

/** GitHub's gist file shape: content inline unless a budget left it out. */
export function gistFile(
	gist: { id: string; owner: { username: string } },
	revision: string,
	file: GistFile,
): Shape<"gistFile"> {
	const language = detectLanguage(file.path);
	const mime = getMimeType(file.path);
	const type = isMarkdownFile(file.path)
		? "text/markdown"
		: mime === "application/octet-stream"
			? "text/plain"
			: mime;
	return {
		filename: file.path,
		type,
		language: language === "plaintext" ? null : language,
		raw_url: htmlUrl(
			`/${gist.owner.username}/${gist.id}/raw/${encodePath(revision)}/${encodePath(file.path)}`,
		),
		size: file.size,
		truncated: file.truncated,
		...(file.content !== null && {
			content: new TextDecoder().decode(file.content),
		}),
	};
}

/** A gist as lists return it: metadata, comment count and the files at one revision. */
export function gistSimple(
	gist: GistRowWithOwner,
	files: readonly GistFile[],
	comments: number,
	revision = "HEAD",
): Shape<"gistSimple"> {
	const api = `/gists/${gist.id}`;
	return {
		url: apiUrl(api),
		forks_url: apiUrl(`${api}/forks`),
		commits_url: apiUrl(`${api}/commits`),
		id: gist.id,
		node_id: encodeNodeId("Gist", gist.id),
		git_pull_url: htmlUrl(`/${gist.id}.git`),
		git_push_url: htmlUrl(`/${gist.id}.git`),
		html_url: htmlUrl(`/${gist.owner.username}/${gist.id}`),
		files: Object.fromEntries(
			files.map((file) => [file.path, gistFile(gist, revision, file)]),
		),
		public: gist.visibility === "public",
		created_at: isoTimestamp(gist.createdAt),
		updated_at: isoTimestamp(gist.updatedAt),
		description: gist.description,
		comments,
		comments_url: apiUrl(`${api}/comments`),
		owner: simpleUser(gist.owner),
		user: simpleUser(gist.owner),
		truncated: false,
	};
}

/** A single gist: {@link gistSimple} plus the gist it was forked from. */
export function gist(
	gist: GistRowWithOwner,
	files: readonly GistFile[],
	comments: number,
	revision = "HEAD",
	forkOf: {
		gist: GistRowWithOwner;
		files: readonly GistFile[];
		comments: number;
	} | null = null,
): Shape<"gist"> {
	return {
		...gistSimple(gist, files, comments, revision),
		fork_of: forkOf
			? gistSimple(forkOf.gist, forkOf.files, forkOf.comments)
			: null,
	};
}

/** One revision in a gist's history. */
export function gistCommit(
	gist: { id: string },
	entry: GistCommit,
	author: PublicUser | null,
): Shape<"gistCommit"> {
	const sha = entry.commit.oid;
	return {
		url: apiUrl(`/gists/${gist.id}/${sha}`),
		version: sha,
		user: author ? simpleUser(author) : null,
		change_status: {
			total: entry.changeStatus.total,
			additions: entry.changeStatus.additions,
			deletions: entry.changeStatus.deletions,
		},
		committed_at: isoTimestamp(
			new Date(entry.commit.commit.committer.timestamp * 1000),
		),
	};
}

/** A comment on a gist; only its author is ever the gist's owner here. */
export function gistComment(
	gist: { id: string; ownerId: string },
	comment: GistCommentWithAuthor,
): Shape<"gistComment"> {
	return {
		id: comment.id,
		node_id: Buffer.from(`GistComment:${comment.id}`).toString("base64"),
		url: apiUrl(`/gists/${gist.id}/comments/${comment.id}`),
		body: comment.body,
		user: simpleUser(comment.author),
		created_at: isoTimestamp(comment.createdAt),
		updated_at: isoTimestamp(comment.updatedAt),
		author_association: comment.userId === gist.ownerId ? "OWNER" : "NONE",
	};
}
