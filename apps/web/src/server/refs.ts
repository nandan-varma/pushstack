/**
 * The web branches and tags pages (`/{owner}/{repo}/branches`, `…/tags`):
 * one page of refs with their commits, and what GitHub shows beside each.
 */
import { createServerFn } from "@tanstack/react-start";
import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import { z } from "zod";
import { db } from "#/db";
import { issues, pullRequests, releases } from "#/db/app-schema";
import {
	MAX_REF_PAGE,
	MAX_SEARCH_QUERY_CHARS,
	REF_PAGE_SIZE,
} from "#/lib/limits";
import {
	listBranchProtectionRules,
	matchBranchProtection,
} from "./branch-protection-store";
import {
	type BranchRow,
	getBranchRows,
	getTagRows,
	type TagRow,
} from "./git-read";
import { ownerKeyOf } from "./git-storage-naming";
import { perfStep } from "./perf-log";
import { readInput } from "./read-input";
import { readWithAccess } from "./repo-access";

const pageInput = z.object({
	repoId: z.number(),
	page: z.number().int().min(1).max(MAX_REF_PAGE).default(1),
});

export interface BranchPull {
	number: number;
	state: "open" | "closed" | "merged";
	isDraft: boolean;
}

export interface BranchListItem extends BranchRow {
	protected: boolean;
	/** The newest pull request this repository's branch heads, if any. */
	pull: BranchPull | null;
}

/** The newest pull request headed by each of `names` in `repoId` itself. */
async function pullsByHead(
	repoId: number,
	names: string[],
): Promise<Map<string, BranchPull>> {
	const byHead = new Map<string, BranchPull>();
	if (names.length === 0) return byHead;
	const rows = await db
		.select({
			branch: pullRequests.sourceBranch,
			number: issues.number,
			status: issues.status,
			mergedAt: pullRequests.mergedAt,
			isDraft: pullRequests.isDraft,
		})
		.from(pullRequests)
		.innerJoin(issues, eq(issues.id, pullRequests.issueId))
		.where(
			and(
				eq(issues.repoId, repoId),
				isNull(pullRequests.headOwner),
				inArray(pullRequests.sourceBranch, names),
			),
		)
		.orderBy(desc(issues.number));
	for (const row of rows) {
		if (byHead.has(row.branch)) continue;
		byHead.set(row.branch, {
			number: row.number,
			state: row.mergedAt ? "merged" : row.status,
			isDraft: row.isDraft,
		});
	}
	return byHead;
}

export const getBranchList = createServerFn({ method: "GET" })
	.validator(
		readInput(
			pageInput.extend({
				query: z.string().trim().max(MAX_SEARCH_QUERY_CHARS).default(""),
			}),
		),
	)
	.handler(({ data }) =>
		readWithAccess(`getBranchList p${data.page}`, data.repoId, async (repo) => {
			const [{ total, rows }, rules] = await Promise.all([
				perfStep("branch rows", () =>
					getBranchRows(ownerKeyOf(repo), repo.name, {
						offset: (data.page - 1) * REF_PAGE_SIZE,
						limit: REF_PAGE_SIZE,
						query: data.query,
					}),
				),
				listBranchProtectionRules(repo.id),
			]);
			const pulls = await pullsByHead(
				repo.id,
				rows.map((row) => row.name),
			);
			const branches: BranchListItem[] = rows.map((row) => ({
				...row,
				protected: matchBranchProtection(rules, row.name) !== null,
				pull: pulls.get(row.name) ?? null,
			}));
			return { total, pageSize: REF_PAGE_SIZE, branches };
		}),
	);

export interface TagListItem extends TagRow {
	/** The published release for this tag, if any. */
	release: { name: string | null } | null;
}

export const getTagList = createServerFn({ method: "GET" })
	.validator(readInput(pageInput))
	.handler(({ data }) =>
		readWithAccess(`getTagList p${data.page}`, data.repoId, async (repo) => {
			const { total, rows } = await perfStep("tag rows", () =>
				getTagRows(ownerKeyOf(repo), repo.name, {
					offset: (data.page - 1) * REF_PAGE_SIZE,
					limit: REF_PAGE_SIZE,
				}),
			);
			const names = rows.map((row) => row.name);
			const published =
				names.length === 0
					? []
					: await db
							.select({ tagName: releases.tagName, name: releases.name })
							.from(releases)
							.where(
								and(
									eq(releases.repoId, repo.id),
									eq(releases.draft, false),
									inArray(releases.tagName, names),
								),
							);
			const byTag = new Map(published.map((r) => [r.tagName, r]));
			const tags: TagListItem[] = rows.map((row) => {
				const release = byTag.get(row.name);
				return { ...row, release: release ? { name: release.name } : null };
			});
			return { total, pageSize: REF_PAGE_SIZE, tags };
		}),
	);
