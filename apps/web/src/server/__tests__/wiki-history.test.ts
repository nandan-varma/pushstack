/**
 * @vitest-environment node
 *
 * Wiki page history (#395): `_history` lists a page's commits newest first,
 * bounded by MAX_WIKI_HISTORY_PAGE_SIZE, and a revision renders the page as
 * that commit left it; a sha outside the page's history, or a repository
 * without a wiki, is a 404.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("#/db", async () => ({
	db: await (await import("../../test/d1-db")).createTestDb(),
}));
vi.mock("@tanstack/react-start", () => import("../../test/server-test-utils"));
vi.mock(
	"#/server/session",
	async () => (await import("../../test/app-harness")).sessionModule,
);

const { createUsers, signIn } = await import("../../test/app-harness");
const users = await createUsers("alice");
const { call, mintToken, post } = await import("../../test/api-client");
const { MAX_WIKI_HISTORY_PAGE_SIZE } = await import("#/lib/limits");
const { getWikiHistory, getWikiRevision, saveWikiPage } = await import(
	"../wiki"
);
const { updateRepository } = await import("../repositories");

let repoId: number;
const shas: string[] = [];

async function rejectsNotFound(promise: Promise<unknown>): Promise<void> {
	const error = await promise.then(
		() => null,
		(caught: unknown) => caught,
	);
	expect(error).toMatchObject({ isNotFound: true });
}

beforeAll(async () => {
	const token = await mintToken(users.alice, ["repo:write"]);
	const created = await call("/user/repos", post(token, { name: "notes" }));
	expect(created.status).toBe(201);
	repoId = created.body.id;
	signIn(users.alice);
	for (const content of ["first\n", "second\n", "third\n"]) {
		const saved = await saveWikiPage({
			data: { repoId, page: "Home", content },
		});
		shas.push(saved.commitSha);
	}
	await saveWikiPage({ data: { repoId, page: "Other", content: "other\n" } });
});

describe("wiki page history", () => {
	it("lists a page's commits newest first", async () => {
		const history = await getWikiHistory({ data: { repoId, page: "Home" } });
		expect(history.commits.map((commit) => commit.sha)).toEqual(
			[...shas].reverse(),
		);
		expect(history.commits[0]?.message).toBe("Updated Home");
	});

	it("is bounded by the page size", async () => {
		for (let i = 0; i <= MAX_WIKI_HISTORY_PAGE_SIZE; i++) {
			await saveWikiPage({
				data: { repoId, page: "Busy", content: `${i}\n` },
			});
		}
		const history = await getWikiHistory({ data: { repoId, page: "Busy" } });
		expect(history.commits).toHaveLength(MAX_WIKI_HISTORY_PAGE_SIZE);
	});

	it("renders the page as an old revision left it", async () => {
		const first = await getWikiRevision({
			data: { repoId, page: "Home", sha: shas[0] as string },
		});
		expect(first.content).toBe("first\n");
		expect(first.revision.sha).toBe(shas[0]);
	});

	it("is a 404 for a commit outside the page's history", async () => {
		const other = await getWikiHistory({ data: { repoId, page: "Other" } });
		await rejectsNotFound(
			getWikiRevision({
				data: { repoId, page: "Home", sha: other.commits[0]?.sha as string },
			}),
		);
		await rejectsNotFound(
			getWikiRevision({ data: { repoId, page: "Home", sha: "0".repeat(40) } }),
		);
	});

	it("is a 404 once the repository's wiki is off", async () => {
		await updateRepository({ data: { id: repoId, hasWiki: false } });
		await rejectsNotFound(getWikiHistory({ data: { repoId, page: "Home" } }));
		await updateRepository({ data: { id: repoId, hasWiki: true } });
	});
});
