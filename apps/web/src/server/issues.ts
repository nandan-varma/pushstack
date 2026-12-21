import { inputs } from "@pushstack/api-contract";
import { notFound } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { db } from "#/db";
import { issues } from "#/db/app-schema";
import {
	MAX_ASSIGNEES,
	MAX_BODY_CHARS,
	MAX_LIST_SKIP,
	MAX_SEARCH_QUERY_CHARS,
	MAX_TEMPLATE_FILENAME_CHARS,
	MAX_THREAD_REFERENCES,
} from "#/lib/limits";
import { parseSearchQuery } from "#/lib/search-query";
import {
	convertIssueToDiscussion as convertToDiscussion,
	findDiscussionCategoryById,
} from "./discussion-store";
import {
	createIssueForUser,
	issueLabelsSchema,
	updateIssueThreadFields,
} from "./issue-store";
import { listLabels } from "./label-store";
import { readInput, threadNumberSchema } from "./read-input";
import {
	canWriteRepo,
	getViewerRepositoryAccess,
	readWithAccess,
	requireNotArchived,
	requireParticipateAccess,
	writeWithAccess,
} from "./repo-access";
import { readRepoByName } from "./repository-lookup";
import { loadRepositoryTemplates } from "./repository-templates-store";
import { getCurrentUser } from "./session";
import { searchFilter, searchSort } from "./thread-search";
import {
	findIssueById,
	findThread,
	issueView,
	listThreads,
} from "./thread-store";

export const createIssue = createServerFn({ method: "POST" })
	.validator(
		z.object({
			repoId: z.number(),
			title: inputs.threadTitle,
			body: z.string().max(MAX_BODY_CHARS).optional(),
			labels: issueLabelsSchema.optional(),
			assignees: z.array(z.string().max(100)).max(MAX_ASSIGNEES).optional(),
			template: z.string().min(1).max(MAX_TEMPLATE_FILENAME_CHARS).optional(),
		}),
	)
	.handler(async ({ data }) => {
		const currentUser = await getCurrentUser();
		await requireParticipateAccess(data.repoId, currentUser.id);
		// A template's metadata is trusted repository configuration. Resolve it at
		// the default branch rather than trusting a reporter's submitted labels.
		const template = data.template
			? await readWithAccess(
					"createIssue template",
					data.repoId,
					async (repo) => {
						const templates = await loadRepositoryTemplates(repo);
						// Like GitHub, an unknown template name falls back to a blank issue.
						return templates.issueTemplates.find(
							(item) => item.filename === data.template,
						);
					},
				)
			: undefined;
		const knownLabels = template ? await listLabels(data.repoId) : [];
		const templateLabels = knownLabels
			.filter((label) =>
				template?.labels.some(
					(name) => name.toLowerCase() === label.name.toLowerCase(),
				),
			)
			.map((label) => label.name);
		const canWrite = await canWriteRepo(data.repoId, currentUser.id);
		const labels = canWrite ? (data.labels ?? templateLabels) : templateLabels;
		const assignees = canWrite
			? (data.assignees ?? template?.assignees ?? [])
			: (template?.assignees ?? []);
		return createIssueForUser(data.repoId, currentUser.id, {
			title: data.title,
			body: data.body,
			labels,
			assignees,
		});
	});

export const getIssues = createServerFn({ method: "GET" })
	.validator(
		z.object({
			repoId: z.number(),
			limit: z.number().int().min(1).max(100).default(100),
			skip: z.number().int().min(0).max(MAX_LIST_SKIP).default(0),
			query: z.string().max(MAX_SEARCH_QUERY_CHARS).default(""),
		}),
	)
	.handler(({ data }) => {
		const search = parseSearchQuery(data.query);
		const requested = search.status ?? "open";
		// An issue can't be merged, and only `is:issue` names this list.
		const matchesNothing =
			search.matchesNothing ||
			(search.type !== undefined && search.type !== "issue") ||
			requested === "merged";
		const status = requested === "merged" ? "open" : requested;
		return readWithAccess(`getIssues ${status}`, data.repoId, async () => {
			if (matchesNothing) return [];
			const { threads } = await listThreads(
				{
					repoId: data.repoId,
					kind: "issue",
					...(status !== "all" && { state: status }),
					...searchFilter(search),
				},
				{
					sort: searchSort(search.sort),
					limit: data.limit,
					offset: data.skip,
				},
			);
			return threads.map(issueView);
		});
	});

export const getThreadReferences = createServerFn({ method: "GET" })
	.validator(
		z.object({
			repoId: z.number().int().positive(),
			numbers: z.array(threadNumberSchema).min(1).max(MAX_THREAD_REFERENCES),
		}),
	)
	.handler(({ data }) =>
		readWithAccess("getThreadReferences", data.repoId, () =>
			db
				.select({ number: issues.number, kind: issues.kind })
				.from(issues)
				.where(
					and(
						eq(issues.repoId, data.repoId),
						inArray(issues.number, data.numbers),
						inArray(issues.kind, ["issue", "pull_request"]),
					),
				),
		),
	);

export const getIssueByNumber = createServerFn({ method: "GET" })
	.validator(
		readInput(
			z.object({
				owner: z.string(),
				name: z.string(),
				number: threadNumberSchema,
			}),
		),
	)
	.handler(({ data }) =>
		readRepoByName(
			`getIssueByNumber ${data.owner}/${data.name}#${data.number}`,
			data.owner,
			data.name,
			async (repo) => {
				const [issue, viewer] = await Promise.all([
					findThread(repo.id, data.number, "issue"),
					getViewerRepositoryAccess(repo.id),
				]);
				if (!issue) throw notFound();
				return { ...issueView(issue), viewer };
			},
		),
	);

export const updateIssue = createServerFn({ method: "POST" })
	.validator(
		z.object({
			issueId: z.number(),
			title: inputs.threadTitle.optional(),
			body: z.string().max(MAX_BODY_CHARS).optional(),
			status: z.enum(["open", "closed"]).optional(),
		}),
	)
	.handler(async ({ data }) => {
		const currentUser = await getCurrentUser();
		const issue = await findIssueById(data.issueId);
		if (!issue) throw notFound();
		// The author may edit, close and reopen their own issue; anyone else's
		// needs write access.
		await requireNotArchived(issue.repoId);
		const canWrite = await canWriteRepo(issue.repoId, currentUser.id);
		if (!canWrite && issue.authorId !== currentUser.id) {
			throw new Error("Access denied");
		}
		const { issueId, status, ...fields } = data;
		return updateIssueThreadFields(issue, currentUser.id, {
			...fields,
			status,
		});
	});

/** The issue becomes a discussion on the same `#N`, if the repository has them. */
export const convertIssueToDiscussion = createServerFn({ method: "POST" })
	.validator(
		z.object({
			issueId: z.number().int().positive(),
			categoryId: z.number().int().positive(),
		}),
	)
	.handler(async ({ data }) => {
		const issue = await findIssueById(data.issueId);
		if (!issue) throw notFound();
		return writeWithAccess(issue.repoId, async (repo, user) => {
			if (!repo.hasDiscussions)
				throw new Error("Discussions are disabled for this repository");
			const category = await findDiscussionCategoryById(data.categoryId);
			if (!category || category.repoId !== repo.id) throw notFound();
			await convertToDiscussion(issue, user.id, category.id);
			return { number: issue.number };
		});
	});
