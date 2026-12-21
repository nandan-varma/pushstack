import { createServerFn } from "@tanstack/react-start";
import { and, desc, or, type SQL } from "drizzle-orm";
import { z } from "zod";
import { db } from "#/db";
import { MAX_SEARCH_QUERY_CHARS } from "#/lib/limits";
import { parseRepositoryQuery } from "#/lib/topics";
import { listUserActivity } from "./activity";
import { jsonArrayContains, likeContains } from "./db-filters";
import { perfContext } from "./perf-log";
import { publicUserFields } from "./repository-lookup";
import { repositoriesWithOwner } from "./search-scope";
import { getCurrentUserOptional } from "./session";
import { searchThreads } from "./thread-search";

const searchSchema = z.object({
	query: z.string().trim().min(1).max(MAX_SEARCH_QUERY_CHARS),
	limit: z.number().int().min(1).max(100).default(20),
});

/**
 * Repositories by name or `topic:` qualifier: public ones, plus the caller's
 * own private ones.
 */
export const searchRepositories = createServerFn({ method: "GET" })
	.validator(searchSchema)
	.handler(async ({ data }) => {
		const currentUser = await getCurrentUserOptional();
		const { text, topics } = parseRepositoryQuery(data.query);
		return db.query.repositories.findMany({
			where: {
				...((text || topics.length > 0) && {
					RAW: (table) =>
						and(
							text ? likeContains(table.name, text) : undefined,
							...topics.map((topic) => jsonArrayContains(table.topics, topic)),
						) as SQL,
				}),
				OR: [
					{ visibility: "public" },
					...(currentUser ? [{ ownerId: currentUser.id }] : []),
				],
			},
			with: { owner: publicUserFields },
			orderBy: (table) => [desc(table.updatedAt), desc(table.id)],
			limit: data.limit,
		});
	});

/** Users by name or username (public profile fields only). */
export const searchUsers = createServerFn({ method: "GET" })
	.validator(searchSchema)
	.handler(({ data }) =>
		db.query.user.findMany({
			...publicUserFields,
			where: {
				RAW: (table) =>
					or(
						likeContains(table.name, data.query),
						likeContains(table.username, data.query),
					) as SQL,
			},
			limit: data.limit,
		}),
	);

/**
 * Issues and pull requests in GitHub's issue search syntax, across the
 * repositories the caller can read: the web search's Issues and Pull requests
 * tabs (`is:issue` / `is:pr` narrow them, as on GitHub).
 */
export const searchIssues = createServerFn({ method: "GET" })
	.validator(searchSchema.extend({ kind: z.enum(["issue", "pr"]) }))
	.handler(async ({ data }) => {
		const currentUser = await getCurrentUserOptional();
		const { threads, total } = await searchThreads(
			`${data.query} is:${data.kind}`,
			currentUser?.id ?? null,
			{ limit: data.limit, offset: 0 },
		);
		const repos = await repositoriesWithOwner([
			...new Set(threads.map((thread) => thread.repoId)),
		]);
		return {
			total,
			items: threads.map((thread) => {
				const repo = repos.get(thread.repoId);
				// A result whose repository did not load is a failure, not a gap.
				if (!repo) throw new Error("Search result repository missing");
				return {
					id: thread.id,
					kind: thread.kind,
					number: thread.number,
					title: thread.title,
					status: thread.pullRequest?.mergedAt
						? ("merged" as const)
						: thread.status,
					draft: thread.pullRequest?.isDraft ?? false,
					createdAt: thread.createdAt,
					author: thread.author.username,
					labels: thread.labels,
					commentsCount: thread.commentsCount,
					owner: repo.owner.username,
					name: repo.name,
				};
			}),
		};
	});

export const getUserActivity = createServerFn({ method: "GET" })
	.validator(
		z.object({
			userId: z.string().optional(),
			limit: z.number().int().min(1).max(100).default(50),
		}),
	)
	.handler(({ data }) =>
		perfContext(`getUserActivity ${data.userId ?? "self"}`, async () => {
			const currentUser = await getCurrentUserOptional();
			const userId = data.userId ?? currentUser?.id;
			if (!userId) throw new Error("Authentication required");
			return listUserActivity(userId, {
				includePrivate: userId === currentUser?.id,
				limit: data.limit,
			});
		}),
	);
