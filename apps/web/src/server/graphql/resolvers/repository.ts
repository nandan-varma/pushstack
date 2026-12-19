/**
 * Repository domain: `repository`, `repositoryOwner`, `user`, the
 * `Repository` type, `User.repositories`/`User.repository` and the
 * `createRepository` mutation. Permissions come from repo-access.ts; a
 * repository the caller can't read is null plus a NOT_FOUND error, as on
 * GitHub.
 */
import {
	and,
	asc,
	count,
	desc,
	eq,
	exists,
	inArray,
	or,
	type SQL,
	sql,
} from "drizzle-orm";
import { db } from "#/db";
import {
	organizations,
	type Repository,
	repositories,
	repositoryCollaborators,
	stars,
} from "#/db/app-schema";
import { user } from "#/db/schema";
import {
	MAX_REPO_DESCRIPTION_CHARS,
	MAX_REPO_HOMEPAGE_CHARS,
} from "#/lib/limits";
import { STORAGE_NAME_RE } from "#/lib/storage-name";
import { htmlUrl, isoTimestamp } from "../../api/http";
import { starCounts } from "../../api/repos";
import { findBranchProtection } from "../../branch-protection-store";
import { getBranches } from "../../git-read";
import { ownerKeyOf } from "../../git-storage-naming";
import {
	ARCHIVED_MESSAGE,
	getAccessForRepository,
	readableRepositoriesCondition,
} from "../../repo-access";
import {
	createRepositoryForOwner,
	createRepositoryInputSchema,
	RepositoryExistsError,
	repoNameSchema,
} from "../../repository-create";
import { readableForkCounts } from "../../repository-fork";
import {
	findRepositoryByName,
	type PublicUser,
	publicUserColumns,
	repoOwnerColumns,
	repositoryOwnerOf,
} from "../../repository-lookup";
import {
	ArchivedRepositoryError,
	InvalidHomepageError,
	RepositoryNameTakenError,
	updateRepositorySettings,
} from "../../repository-settings";
import { offsetConnection } from "../connection";
import type { GraphQLContext } from "../context";
import {
	forbidden,
	notFound,
	repositoryNotFound,
	unprocessable,
} from "../errors";
import { decodeNodeId, encodeNodeId, rowIdOfNodeKey } from "../node-id";
import { blameOf, readCommitNode, resolveObject, signatureOf } from "./commit";
import { loadUser, loadUserByLogin, type UserNode, userNode } from "./core";
import type {
	CreateRepositoryInput,
	Ref,
	RepositoryForksArgs,
	UpdateRepositoryInput,
	UserRepositoriesArgs,
} from "./generated";
import { repositoryMilestoneFields } from "./milestones";
import {
	loadOrganizationByLogin,
	organizationNode,
	organizationOwnerNode,
} from "./organizations";
import { arrayConnection } from "./pulls-detail";
import {
	releaseNodeLoaders,
	releaseTypeResolvers,
	repositoryReleaseFields,
} from "./releases";
import {
	labelMutationResolvers,
	repositoryLabelFields,
} from "./repository-labels";
import { loadRepositoryById, requireRepoScope } from "./repository-write";
import { repositoryTemplateFields, templateTypeResolvers } from "./templates";
import type { DomainResolvers, NodeLoader } from "./types";

export type RepoRole =
	"owner" | "admin" | "maintain" | "write" | "triage" | "read" | "anonymous";
export type RepoRow = Repository & { owner: PublicUser & { login: string } };

export interface RepositoryNode {
	__typename: "Repository";
	id: string;
	databaseId: number;
	name: string;
	nameWithOwner: string;
	description: string | null;
	url: string;
	resourcePath: string;
	createdAt: string;
	updatedAt: string;
	/** Not tracked yet: GitHub's value for a repository never pushed to. */
	pushedAt: null;
	archivedAt: null;
	isPrivate: boolean;
	visibility: "PUBLIC" | "PRIVATE";
	// Facts of PushStack, not defaults: there are no mirrors or locks.
	isFork: boolean;
	isTemplate: boolean;
	isMirror: false;
	mirrorUrl: null;
	isArchived: boolean;
	isLocked: false;
	isInOrganization: boolean;
	hasIssuesEnabled: boolean;
	hasWikiEnabled: boolean;
	hasProjectsEnabled: boolean;
	hasDiscussionsEnabled: boolean;
	homepageUrl: string | null;
	templateRepository: null;
	mergeCommitAllowed: boolean;
	squashMergeAllowed: boolean;
	rebaseMergeAllowed: boolean;
	deleteBranchOnMerge: false;
	sshUrl: string;
	/** Internal: the row and the caller's role, for the computed fields. */
	row: RepoRow;
	role: RepoRole;
}

export function repositoryNode(row: RepoRow, role: RepoRole): RepositoryNode {
	const fullName = `${row.owner.username}/${row.name}`;
	const host = new URL(htmlUrl("/")).host;
	return {
		__typename: "Repository",
		id: encodeNodeId("Repository", row.id),
		databaseId: row.id,
		name: row.name,
		nameWithOwner: fullName,
		description: row.description,
		url: htmlUrl(`/${fullName}`),
		resourcePath: `/${fullName}`,
		createdAt: isoTimestamp(row.createdAt),
		updatedAt: isoTimestamp(row.updatedAt),
		pushedAt: null,
		archivedAt: null,
		isPrivate: row.visibility === "private",
		visibility: row.visibility === "private" ? "PRIVATE" : "PUBLIC",
		isFork: row.isFork,
		isTemplate: row.isTemplate,
		isMirror: false,
		mirrorUrl: null,
		isArchived: row.archived,
		isLocked: false,
		isInOrganization: row.organizationId !== null,
		hasIssuesEnabled: row.hasIssues,
		hasWikiEnabled: row.hasWiki,
		hasProjectsEnabled: row.hasProjects,
		hasDiscussionsEnabled: row.hasDiscussions,
		homepageUrl: row.homepage,
		templateRepository: null,
		mergeCommitAllowed: row.allowMergeCommit,
		squashMergeAllowed: row.allowSquashMerge,
		rebaseMergeAllowed: row.allowRebaseMerge,
		deleteBranchOnMerge: false,
		sshUrl: `git@${host}:${fullName}.git`,
		row,
		role,
	};
}

const PERMISSION: Record<
	RepoRole,
	"ADMIN" | "MAINTAIN" | "WRITE" | "TRIAGE" | "READ"
> = {
	owner: "ADMIN",
	admin: "ADMIN",
	maintain: "MAINTAIN",
	write: "WRITE",
	triage: "TRIAGE",
	read: "READ",
	// Anyone who can see a public repository may read it.
	anonymous: "READ",
};

/** A readable repository by coordinates, or null (missing and unreadable alike). */
export async function readableRepositoryNode(
	ctx: GraphQLContext,
	owner: string,
	name: string,
): Promise<RepositoryNode | null> {
	if (!STORAGE_NAME_RE.test(owner) || !STORAGE_NAME_RE.test(name)) return null;
	return ctx.memo(`repository:${owner}/${name}`, async () => {
		const row = await findRepositoryByName(owner, name);
		if (!row) return null;
		const access = await getAccessForRepository(row, ctx.caller.userId);
		return access.canRead ? repositoryNode(row, access.role) : null;
	});
}

/** Branch names, once per repository per request (empty repositories have none). */
function branchesOf(ctx: GraphQLContext, repo: RepositoryNode) {
	return ctx.memo(`branches:${repo.row.id}`, async () =>
		(await getBranches(ownerKeyOf(repo.row), repo.row.name)).map(
			(branch) => branch.name,
		),
	);
}

async function defaultBranchRef(repo: RepositoryNode, ctx: GraphQLContext) {
	const branches = await branchesOf(ctx, repo);
	const name = repo.row.defaultBranch;
	return branches.includes(name) ? refNode(repo, name) : null;
}

export interface RefNode extends Ref {
	/** Internal: the repository, for `target`. */
	repo: RepositoryNode;
}

/** A branch of the repository as a Ref, or null when no such branch exists. */
export async function branchRef(
	ctx: GraphQLContext,
	repo: RepositoryNode,
	branch: string,
): Promise<RefNode | null> {
	return (await branchesOf(ctx, repo)).includes(branch)
		? refNode(repo, branch)
		: null;
}

function refNode(repo: RepositoryNode, branch: string): RefNode {
	return {
		__typename: "Ref",
		id: encodeNodeId("Ref", `${repo.row.id}:refs/heads/${branch}`),
		name: branch,
		prefix: "refs/heads/",
		/** Internal: for `target`. */
		repo,
	};
}

/** `Repository.ref(qualifiedName:)`: a branch as `main` or `refs/heads/main`. */
async function refByName(
	repo: RepositoryNode,
	qualifiedName: string,
	ctx: GraphQLContext,
) {
	const name = qualifiedName.replace(/^refs\/heads\//, "");
	return (await branchesOf(ctx, repo)).includes(name)
		? refNode(repo, name)
		: null;
}

function loadStarCount(ctx: GraphQLContext, repoId: number) {
	return ctx
		.loader<number, number>("star-count", (ids) => starCounts(ids))
		.load(repoId)
		.then((total) => total ?? 0);
}

function loadViewerHasStarred(ctx: GraphQLContext, repoId: number) {
	return ctx
		.loader<number, true>("viewer-starred", async (ids) => {
			const rows = await db
				.select({ repoId: stars.repoId })
				.from(stars)
				.where(
					and(eq(stars.userId, ctx.caller.userId), inArray(stars.repoId, ids)),
				);
			return new Map(rows.map((row) => [row.repoId, true as const]));
		})
		.load(repoId)
		.then((starred) => starred === true);
}

type RepositoriesArgs = UserRepositoriesArgs;

/** A list argument without its null items (GraphQL allows `[X]`). */
const present = <T>(list: (T | null)[] | null | undefined) =>
	list?.filter((item): item is T => item != null);

const collaboratorOf = (userId: string) =>
	exists(
		db
			.select({ one: sql`1` })
			.from(repositoryCollaborators)
			.where(
				and(
					eq(repositoryCollaborators.repoId, repositories.id),
					eq(repositoryCollaborators.userId, userId),
				),
			),
	);

/** `OWNER`/`COLLABORATOR` of `userId`; ORGANIZATION_MEMBER matches nothing. */
function affiliated(
	userId: string,
	affiliations: readonly string[],
): SQL | undefined {
	return (
		or(
			affiliations.includes("OWNER")
				? eq(repositories.ownerId, userId)
				: undefined,
			affiliations.includes("COLLABORATOR")
				? collaboratorOf(userId)
				: undefined,
		) ?? sql`false`
	);
}

export function ordering(orderBy: RepositoriesArgs["orderBy"]): SQL[] {
	if (!orderBy) return [asc(repositories.id)];
	const column =
		orderBy.field === "NAME"
			? sql`lower(${repositories.name})`
			: orderBy.field === "CREATED_AT"
				? repositories.createdAt
				: orderBy.field === "STARGAZERS"
					? sql`(select count(*) from ${stars} where ${stars.repoId} = ${repositories.id})`
					: // No push timestamp yet: updated_at, as the REST API's `pushed` sort.
						repositories.updatedAt;
	return [
		orderBy.direction === "ASC" ? asc(column) : desc(column),
		orderBy.direction === "ASC" ? asc(repositories.id) : desc(repositories.id),
	];
}

async function userRepositories(
	owner: UserNode,
	args: RepositoriesArgs,
	ctx: GraphQLContext,
) {
	const viewer = ctx.caller.userId;
	const privacy = args.privacy ?? args.visibility;
	const where = and(
		affiliated(
			owner.userId,
			// Only nulls (or nothing) left: the schema's default, not "none".
			present(args.ownerAffiliations)?.length
				? (present(args.ownerAffiliations) ?? [])
				: ["OWNER", "COLLABORATOR"],
		),
		args.affiliations
			? affiliated(viewer, present(args.affiliations) ?? [])
			: undefined,
		readableRepositoriesCondition(viewer),
		privacy
			? eq(
					repositories.visibility,
					privacy === "PRIVATE" ? "private" : "public",
				)
			: undefined,
		args.isFork == null ? undefined : eq(repositories.isFork, args.isFork),
		// Nothing is archived-by-filter or internal here.
		args.isArchived === true || privacy === "INTERNAL" ? sql`false` : undefined,
	);
	const [totalRow] = await db
		.select({ total: count() })
		.from(repositories)
		.where(where);
	return offsetConnection(args, totalRow?.total ?? 0, async (offset, limit) => {
		const rows = await db
			.select({
				repo: repositories,
				owner: repoOwnerColumns,
				collaboratorRole: sql<
					"read" | "write" | "admin" | null
				>`(select ${repositoryCollaborators.role} from ${repositoryCollaborators} where ${repositoryCollaborators.repoId} = ${repositories.id} and ${repositoryCollaborators.userId} = ${viewer})`,
			})
			.from(repositories)
			.innerJoin(user, eq(repositories.ownerId, user.id))
			.where(where)
			.orderBy(...ordering(args.orderBy))
			.limit(limit)
			.offset(offset);
		return rows.map(({ repo, owner: ownerRow, collaboratorRole }) =>
			repositoryNode(
				{ ...repo, owner: ownerRow },
				repo.ownerId === viewer
					? "owner"
					: // Neither owner nor collaborator: readable because it is public.
						(collaboratorRole ?? "anonymous"),
			),
		);
	});
}

/** `Repository.forks`: the direct forks the viewer can read, never a private one by count or name. */
async function repositoryForks(
	parent: RepositoryNode,
	args: RepositoryForksArgs,
	ctx: GraphQLContext,
) {
	const viewer = ctx.caller.userId;
	const where = and(
		eq(repositories.forkOfId, parent.row.id),
		readableRepositoriesCondition(viewer),
		args.privacy
			? eq(
					repositories.visibility,
					args.privacy === "PRIVATE" ? "private" : "public",
				)
			: undefined,
	);
	const [totalRow] = await db
		.select({ total: count() })
		.from(repositories)
		.where(where);
	return offsetConnection(args, totalRow?.total ?? 0, async (offset, limit) => {
		const rows = await db
			.select({
				repo: repositories,
				owner: repoOwnerColumns,
				collaboratorRole: sql<
					"read" | "write" | "admin" | null
				>`(select ${repositoryCollaborators.role} from ${repositoryCollaborators} where ${repositoryCollaborators.repoId} = ${repositories.id} and ${repositoryCollaborators.userId} = ${viewer})`,
			})
			.from(repositories)
			.innerJoin(user, eq(repositories.ownerId, user.id))
			.where(where)
			.orderBy(...ordering(args.orderBy))
			.limit(limit)
			.offset(offset);
		return rows.map(({ repo, owner, collaboratorRole }) =>
			repositoryNode(
				{ ...repo, owner },
				repo.ownerId === viewer ? "owner" : (collaboratorRole ?? "anonymous"),
			),
		);
	});
}

function loadForkCount(ctx: GraphQLContext, repoId: number) {
	return ctx
		.loader<number, number>("fork-count", (ids) =>
			readableForkCounts(ids, ctx.caller.userId),
		)
		.load(repoId)
		.then((total) => total ?? 0);
}

/**
 * Repositories by row id, loaded in one query per request batch (`repository-node`),
 * readable ones only (repo-access.ts's SQL read rule), with the caller's role.
 * Null when the repository is missing or the caller cannot read it.
 */
export function repositoryNodeById(
	ctx: GraphQLContext,
	id: number,
): Promise<RepositoryNode | null> {
	const viewer = ctx.caller.userId;
	return ctx
		.loader<number, RepositoryNode>("repository-node", async (ids) => {
			const rows = await db
				.select({
					repo: repositories,
					owner: publicUserColumns,
					organization: {
						id: organizations.id,
						login: organizations.login,
						name: organizations.name,
					},
					collaboratorRole: sql<
						"read" | "write" | "admin" | null
					>`(select ${repositoryCollaborators.role} from ${repositoryCollaborators} where ${repositoryCollaborators.repoId} = ${repositories.id} and ${repositoryCollaborators.userId} = ${viewer})`,
				})
				.from(repositories)
				.leftJoin(user, eq(repositories.ownerId, user.id))
				.leftJoin(
					organizations,
					eq(repositories.organizationId, organizations.id),
				)
				.where(
					and(
						inArray(repositories.id, ids),
						readableRepositoriesCondition(viewer),
					),
				);
			return new Map(
				rows.map((row) => [
					row.repo.id,
					repositoryNode(
						{ ...row.repo, owner: repositoryOwnerOf(row) },
						row.repo.ownerId === viewer
							? "owner"
							: (row.collaboratorRole ?? "anonymous"),
					),
				]),
			);
		})
		.load(id)
		.then((node) => node ?? null);
}

/** `node(id:)` for a repository: {@link repositoryNodeById}. */
const loadRepositoryNode: NodeLoader = async (key, ctx) => {
	const id = rowIdOfNodeKey(key);
	return id === null ? null : repositoryNodeById(ctx, id);
};

const loadRefNode: NodeLoader = async (key, ctx) => {
	const match = /^(\d{1,10}):refs\/heads\/(.+)$/.exec(key);
	if (!match) return null;
	const repo = await loadRepositoryNode(match[1] as string, ctx);
	if (!repo) return null;
	const node = repo as RepositoryNode;
	const name = match[2] as string;
	if (!(await branchesOf(ctx, node)).includes(name)) return null;
	return refNode(node, name);
};

const loadCommitNode: NodeLoader = async (key, ctx, id) => {
	if (!/^[0-9a-f]{40}$/.test(key) || id?.repositoryId === undefined)
		return null;
	const repo = await loadRepositoryNode(String(id.repositoryId), ctx);
	if (!repo) return null;
	return readCommitNode(repo as RepositoryNode, key);
};

async function createRepository(
	input: CreateRepositoryInput,
	ctx: GraphQLContext,
) {
	requireRepoScope(ctx, "createRepository");
	const viewer = await loadUser(ctx, ctx.caller.userId);
	if (!viewer) throw new Error("Authenticated user missing");
	if (input.ownerId != null) {
		const owner = decodeNodeId(input.ownerId);
		if (owner?.type !== "User" || owner.key !== String(viewer.apiId)) {
			throw notFound(
				`Could not resolve to a node with the global id of '${input.ownerId}'`,
			);
		}
	}
	// What PushStack has no notion of is refused, never silently dropped.
	if (input.teamId != null) throw unprocessable("Teams are not supported.");
	if (input.template)
		throw unprocessable("Template repositories are not supported.");
	if (input.homepageUrl)
		throw unprocessable("Homepage URLs are not supported.");
	if (input.hasIssuesEnabled === false) {
		throw unprocessable("Issues cannot be disabled.");
	}
	if (input.visibility === "INTERNAL") {
		throw unprocessable("Internal repositories are not supported.");
	}
	// The same validation as every other create path (limits.ts bounds).
	const parsed = createRepositoryInputSchema.safeParse({
		name: input.name,
		description: input.description ?? undefined,
		hasWiki: input.hasWikiEnabled ?? undefined,
		visibility: input.visibility === "PRIVATE" ? "private" : "public",
	});
	if (!parsed.success) {
		const issue = parsed.error.issues[0];
		const field = issue?.path[0] === "description" ? "Description" : "Name";
		throw unprocessable(`${field} ${issue?.message ?? "is invalid"}`);
	}
	const [owner] = await db
		.select({ ...repoOwnerColumns, email: user.email })
		.from(user)
		.where(eq(user.id, viewer.id));
	if (!owner) throw new Error("Authenticated user missing");
	try {
		const repo = await createRepositoryForOwner(
			{ ...owner, kind: "user", login: owner.username },
			parsed.data,
		);
		return {
			clientMutationId: input.clientMutationId ?? null,
			repository: repositoryNode({ ...repo, owner }, "owner"),
		};
	} catch (error) {
		if (error instanceof RepositoryExistsError) {
			throw unprocessable("Name already exists on this account");
		}
		throw error;
	}
}

/**
 * `updateRepository`: the settings REST `PATCH /repos/{owner}/{repo}` changes
 * (name, description, homepage, issues, wiki, projects, template), through the
 * same `updateRepositorySettings` path. Owners and admins only; an archived
 * repository refuses everything but unarchiving, as REST does. Visibility,
 * topics and default branch are REST-only, as GitHub's input has no field
 * for them.
 */
async function updateRepository(
	input: UpdateRepositoryInput,
	ctx: GraphQLContext,
) {
	requireRepoScope(ctx, "updateRepository");
	const decoded = decodeNodeId(input.repositoryId);
	const repoId =
		decoded?.type === "Repository" ? rowIdOfNodeKey(decoded.key) : null;
	if (repoId === null) {
		throw notFound(
			`Could not resolve to a node with the global id of '${input.repositoryId}'`,
		);
	}
	const {
		repo: row,
		owner,
		access,
	} = await loadRepositoryById(ctx, input.repositoryId);
	if (access.role !== "owner" && access.role !== "admin") {
		throw forbidden("Must have admin rights to Repository.");
	}
	const name = input.name ?? undefined;
	if (name !== undefined) {
		const parsed = repoNameSchema.safeParse(name);
		if (!parsed.success) {
			throw unprocessable(
				`Name ${parsed.error.issues[0]?.message ?? "is invalid"}`,
			);
		}
	}
	if (
		input.description != null &&
		input.description.trim().length > MAX_REPO_DESCRIPTION_CHARS
	) {
		throw unprocessable(
			`Description is too long (maximum is ${MAX_REPO_DESCRIPTION_CHARS} characters)`,
		);
	}
	if (
		input.homepageUrl != null &&
		input.homepageUrl.trim().length > MAX_REPO_HOMEPAGE_CHARS
	) {
		throw unprocessable(
			`Homepage is too long (maximum is ${MAX_REPO_HOMEPAGE_CHARS} characters)`,
		);
	}
	try {
		const updated = await updateRepositorySettings(
			{ ...row, owner },
			{
				name,
				description: input.description?.trim(),
				homepage: input.homepageUrl?.trim(),
				hasIssues: input.hasIssuesEnabled ?? undefined,
				hasWiki: input.hasWikiEnabled ?? undefined,
				hasProjects: input.hasProjectsEnabled ?? undefined,
				isTemplate: input.template ?? undefined,
			},
		);
		return {
			clientMutationId: input.clientMutationId ?? null,
			repository: repositoryNode({ ...updated, owner }, access.role),
		};
	} catch (error) {
		if (error instanceof ArchivedRepositoryError) {
			throw forbidden(ARCHIVED_MESSAGE);
		}
		if (error instanceof InvalidHomepageError) {
			throw unprocessable("Homepage must be an http or https URL");
		}
		if (error instanceof RepositoryNameTakenError) {
			throw unprocessable("Name already exists on this account");
		}
		throw error;
	}
}

export const repositoryResolvers: DomainResolvers = {
	types: {
		Query: {
			repository: async (
				_source,
				args: { owner: string; name: string },
				ctx,
			) => {
				const repo = await readableRepositoryNode(ctx, args.owner, args.name);
				if (!repo) throw repositoryNotFound(args.owner, args.name);
				return repo;
			},
			// GitHub answers an unknown owner with null and no error here...
			repositoryOwner: async (_source, args: { login: string }, ctx) => {
				const row = await loadUserByLogin(ctx, args.login);
				if (row) return userNode(row);
				const organization = await loadOrganizationByLogin(ctx, args.login);
				return organization ? organizationNode(organization) : null;
			},
			// ...but with NOT_FOUND for `user`.
			user: async (_source, args: { login: string }, ctx) => {
				const row = await loadUserByLogin(ctx, args.login);
				if (!row) {
					throw notFound(
						`Could not resolve to a User with the login of '${args.login}'.`,
					);
				}
				return userNode(row);
			},
		},
		Mutation: {
			createRepository: (
				_source,
				args: { input: CreateRepositoryInput },
				ctx,
			) => createRepository(args.input, ctx),
			updateRepository: (
				_source,
				args: { input: UpdateRepositoryInput },
				ctx,
			) => updateRepository(args.input, ctx),
			...labelMutationResolvers,
		},
		User: {
			repositories: (source: UserNode, args: RepositoriesArgs, ctx) =>
				userRepositories(source, args, ctx),
			repository: (source: UserNode, args: { name: string }, ctx) =>
				readableRepositoryNode(ctx, source.login, args.name),
		},
		Ref: {
			target: (source) => readCommitNode(source.repo, source.name),
			branchProtectionRule: async (source: RefNode) => {
				const protection = await findBranchProtection(
					source.repo.row.id,
					source.name,
				);
				return (
					protection && {
						requiresStrictStatusChecks:
							protection.rule.requiredStatusChecksStrict ?? false,
					}
				);
			},
		},
		Commit: {
			blame: (source, args) => blameOf(source, args),
			signature: (source) => signatureOf(source),
			// The message after its headline, as GitHub's `messageBody`.
			messageBody: (source) =>
				source.message.split("\n").slice(1).join("\n").trim(),
			// One author per commit; no co-author trailers are parsed.
			authors: (source, args) =>
				arrayConnection(args, [{ ...source.authorActor, user: null }]),
		},
		...releaseTypeResolvers,
		...templateTypeResolvers,
		Repository: {
			...repositoryReleaseFields,
			...repositoryTemplateFields,
			...repositoryLabelFields,
			...repositoryMilestoneFields,
			owner: async (source: RepositoryNode, _args, ctx) => {
				if (source.row.organizationId) {
					return organizationOwnerNode(ctx, source.row.organizationId);
				}
				if (!source.row.ownerId) throw new Error("Repository owner missing");
				const row = await loadUser(ctx, source.row.ownerId);
				if (!row) throw new Error("Repository owner missing");
				return userNode(row);
			},
			defaultBranchRef: (source: RepositoryNode, _args, ctx) =>
				defaultBranchRef(source, ctx),
			object: (source, args) => resolveObject(source, args),
			ref: (source, args, ctx) => refByName(source, args.qualifiedName, ctx),
			isEmpty: async (source: RepositoryNode, _args, ctx) =>
				(await branchesOf(ctx, source)).length === 0,
			stargazerCount: (source: RepositoryNode, _args, ctx) =>
				loadStarCount(ctx, source.row.id),
			viewerHasStarred: (source: RepositoryNode, _args, ctx) =>
				loadViewerHasStarred(ctx, source.row.id),
			// A parent the viewer cannot read is null, never named.
			parent: (source: RepositoryNode, _args, ctx) =>
				source.row.forkOfId === null
					? null
					: (loadRepositoryNode(
							String(source.row.forkOfId),
							ctx,
						) as Promise<RepositoryNode | null>),
			forkCount: (source: RepositoryNode, _args, ctx) =>
				loadForkCount(ctx, source.row.id),
			forks: (source: RepositoryNode, args: RepositoryForksArgs, ctx) =>
				repositoryForks(source, args, ctx),
			viewerPermission: (source: RepositoryNode) => PERMISSION[source.role],
			viewerCanAdminister: (source: RepositoryNode) =>
				source.role === "owner" || source.role === "admin",
		},
	},
	nodes: {
		Repository: loadRepositoryNode,
		Ref: loadRefNode,
		Commit: loadCommitNode,
		...releaseNodeLoaders(loadRepositoryNode),
	},
};
