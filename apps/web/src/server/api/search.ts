import {
	parseRepositorySearchQuery,
	UnservedQuery,
} from "#/lib/repository-search-query";
import { repositorySearchWhere } from "../repository-search";
import { repositoriesWithOwner } from "../search-scope";
import { searchThreads } from "../thread-search";
import type { ApiContext } from "./auth";
import { json, linkHeader, pageParams, validationFailedError } from "./http";
import { queryParams } from "./input";
import { listRepositories, repositoryShapes } from "./repos";
import type { Shape } from "./serializers";
import { serializeThreads } from "./threads";

/** A query the search refuses, as GitHub's 422 `Validation Failed` names the field. */
function refused(error: unknown): never {
	if (error instanceof UnservedQuery) {
		throw validationFailedError("Validation Failed", [
			{
				resource: "Search",
				field: "q",
				code: "invalid",
				message: error.message,
			},
		]);
	}
	throw error;
}

/** `GET /search/repositories`: newest-updated first (no best-match ranking). */
export async function searchRepositoriesHandler(ctx: ApiContext) {
	const { q, order } = queryParams(ctx, "search/repos", "Repository");
	let query: ReturnType<typeof parseRepositorySearchQuery>;
	try {
		query = parseRepositorySearchQuery(q);
	} catch (error) {
		refused(error);
	}
	const viewer = ctx.caller?.userId ?? null;
	const where = repositorySearchWhere(query, viewer);
	const { rows, params, total } = await listRepositories(ctx.url, {
		where,
		order: { sort: "updated", direction: order ?? "desc" },
	});
	return json(
		{
			total_count: total,
			incomplete_results: false,
			items: await repositoryShapes(rows, undefined, viewer),
		},
		200,
		linkHeader(ctx.url, params, total),
	);
}

/** `GET /search/issues`: issues and pull requests across the readable repositories. */
export async function searchIssuesHandler(ctx: ApiContext) {
	const { q, sort, order } = queryParams(
		ctx,
		"search/issues-and-pull-requests",
		"Issue",
	);
	const viewer = ctx.caller?.userId ?? null;
	const params = pageParams(ctx.url.searchParams);
	let found: Awaited<ReturnType<typeof searchThreads>>;
	try {
		found = await searchThreads(q, viewer, {
			// One query: the page carries its own total (a window count), and a
			// page past the skip bound still reports the real total.
			limit: params.reachable ? params.perPage : 0,
			offset: params.offset,
			// `sort` and `order` as the REST API names them; the `sort:` qualifier otherwise.
			sort: sort ? { by: sort, direction: order ?? "desc" } : undefined,
		});
	} catch (error) {
		refused(error);
	}
	const repos = await repositoriesWithOwner([
		...new Set(found.threads.map((thread) => thread.repoId)),
	]);
	const shapes = new Map<number, Shape<"issue">>();
	for (const [repoId, repo] of repos) {
		const threads = found.threads.filter((thread) => thread.repoId === repoId);
		for (const shape of await serializeThreads(repo, threads)) {
			shapes.set(shape.id, shape);
		}
	}
	// A result whose repository did not load is a failure, not a null item.
	const items = found.threads.map((thread) => {
		const shape = shapes.get(thread.id);
		if (!shape) throw new Error("Search result repository missing");
		return shape;
	});
	return json(
		{ total_count: found.total, incomplete_results: false, items },
		200,
		linkHeader(ctx.url, params, found.total),
	);
}
