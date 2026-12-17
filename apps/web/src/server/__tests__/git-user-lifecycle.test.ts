import { createHash } from "node:crypto";
import fs, { promises as nodeFs } from "node:fs";
import nodeHttp, { createServer, type Server } from "node:http";
import git, { type HttpClient } from "isomorphic-git";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// isomorphic-git's bundled `isomorphic-git/http/node` transport (built on the
// `simple-get` package) hung indefinitely against this test's plain
// node:http server — reproducibly stuck after the server had already sent a
// complete, correctly-framed response and closed the socket, which points at
// that transport's response/decompression handling rather than anything in
// our protocol implementation. A minimal client built directly on node:http
// (symmetric with the equally-plain node:http server below) sidesteps it
// while still exercising the real wire protocol over a real socket.
const nodeHttpClient: HttpClient = {
	async request({ url, method = "GET", headers = {}, body }) {
		const chunks: Buffer[] = [];
		if (body) {
			for await (const chunk of body) chunks.push(Buffer.from(chunk));
		}
		const requestBody = chunks.length > 0 ? Buffer.concat(chunks) : undefined;

		return new Promise((resolve, reject) => {
			const req = nodeHttp.request(url, { method, headers }, (res) => {
				const responseChunks: Buffer[] = [];
				res.on("data", (chunk: Buffer) => responseChunks.push(chunk));
				res.on("end", () => {
					const responseHeaders: Record<string, string> = {};
					for (const [key, value] of Object.entries(res.headers)) {
						if (value !== undefined) {
							responseHeaders[key] = Array.isArray(value)
								? value.join(", ")
								: value;
						}
					}
					resolve({
						url,
						method,
						statusCode: res.statusCode ?? 0,
						statusMessage: res.statusMessage ?? "",
						headers: responseHeaders,
						body: (async function* () {
							yield new Uint8Array(Buffer.concat(responseChunks));
						})(),
					});
				});
				res.on("error", reject);
			});
			req.on("error", reject);
			if (requestBody) req.write(requestBody);
			req.end();
		});
	},
};

// Must be hoisted so r2.ts's isR2Configured() sees these before any source
// module is imported.
const ENV = vi.hoisted(() => {
	const os = require("node:os");
	const path = require("node:path");
	const base = path.join(os.tmpdir(), `pushstack-lifecycle-${Date.now()}`);
	process.env.R2_BUCKET_NAME = "test-bucket";
	process.env.R2_ENDPOINT = "https://test-account.r2.cloudflarestorage.com";
	process.env.R2_ACCESS_KEY_ID = "test-key";
	process.env.R2_SECRET_ACCESS_KEY = "test-secret";
	return { base, cloneDir: path.join(base, "clone") };
});

const fakeS3 = vi.hoisted(() => ({
	objects: new Map<string, Uint8Array>(),
}));

vi.mock("#/lib/r2", async (importOriginal) => {
	const actual = await importOriginal<typeof import("#/lib/r2")>();
	const { createFetchS3Store } = await import("git-fs-s3/fetch-s3");
	const { createFakeS3 } = await import("git-fs-s3/testing");
	const s3 = createFakeS3({ bucket: "test-bucket" });
	fakeS3.objects = s3.objects;
	return {
		...actual,
		createR2ObjectStoreFromEnv: (
			contentType?: (key: string) => string | undefined,
		) =>
			createFetchS3Store({
				endpoint: "https://test-account.r2.cloudflarestorage.com",
				bucket: "test-bucket",
				accessKeyId: "test-key",
				secretAccessKey: "test-secret",
				contentType,
				fetch: s3.fetch,
			}),
	};
});

vi.mock("#/db", async () => ({
	db: await (await import("../../test/pglite-db")).createTestDb(),
}));

const TEST_USER = {
	id: "user_lifecycle_1",
	username: "octocat",
	email: "octocat@example.com",
	name: "Octo Cat",
};

vi.mock("@tanstack/react-start", () => import("../../test/server-test-utils"));

// The web session only decides who calls createRepository/deleteRepository;
// git auth below is by PAT alone.
vi.mock("../session", () => ({
	getCurrentUser: vi.fn(async () => TEST_USER),
	getCurrentUserOptional: vi.fn(async () => TEST_USER),
}));

const REPO_NAME = "hello-world";
const RENAMED = "hello-renamed";
const README_CONTENT = "# Hello World\n\nCreated in the lifecycle test.\n";
const PAT = "pst_lifecycletestpersonalaccesstoken";

let server: Server;
let baseUrl: string;

function gitClone(
	url: string,
	dir: string,
	credentials?: { username: string; password: string },
): Promise<void> {
	return git.clone({
		fs,
		http: nodeHttpClient,
		dir,
		url,
		onAuth: credentials ? () => credentials : undefined,
	});
}

beforeAll(async () => {
	const { db } = await import("../../db");
	const { user } = await import("../../db/schema");

	await db.insert(user).values({
		id: TEST_USER.id,
		name: TEST_USER.name,
		email: TEST_USER.email,
		emailVerified: true,
		username: TEST_USER.username,
		createdAt: new Date(),
		updatedAt: new Date(),
	});

	const { tokens } = await import("../../db/app-schema");
	await db.insert(tokens).values({
		userId: TEST_USER.id,
		name: "lifecycle-test-token",
		tokenHash: createHash("sha256").update(PAT).digest("hex"),
		scopes: ["repo:write"],
	});

	const { serveGitRequest } = await import("../git-http");
	server = createServer(async (req, res) => {
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(chunk as Buffer);
		const headers = new Headers();
		for (const [k, v] of Object.entries(req.headers)) {
			if (typeof v === "string") headers.set(k, v);
		}
		const response = await serveGitRequest(
			new Request(`http://127.0.0.1${req.url}`, {
				method: req.method,
				headers,
				body: req.method === "GET" ? undefined : Buffer.concat(chunks),
			}),
		);
		res.writeHead(response.status, Object.fromEntries(response.headers));
		res.end(Buffer.from(await response.arrayBuffer()));
	});

	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (!address || typeof address === "string")
		throw new Error("server did not bind a port");
	baseUrl = `http://127.0.0.1:${address.port}`;
}, 30_000);

afterAll(async () => {
	await new Promise<void>((resolve, reject) =>
		server.close((err) => (err ? reject(err) : resolve())),
	);
	await nodeFs.rm(ENV.base, { recursive: true, force: true }).catch(() => {});
});

describe("user -> repo -> clone with PAT -> delete repo -> delete user", () => {
	it("creates the repository as a private repo owned by the user", async () => {
		const { createRepository } = await import("../repositories");

		const repo = await createRepository({
			data: {
				name: REPO_NAME,
				description: "test repo",
				visibility: "private",
			},
		});

		expect(repo.name).toBe(REPO_NAME);
		expect(repo.ownerId).toBe(TEST_USER.id);
		expect(repo.visibility).toBe("private");

		// initBareRepo must leave the default branch HEAD in the RepoStore
		// Durable Object on its own — regression guard for the bug where a
		// post-init sync call deleted HEAD/config as "stale".
		const { repoRefStore } = await import("../git-ref-store");
		const snapshot = await repoRefStore(
			TEST_USER.username,
			REPO_NAME,
		).snapshot();
		expect(snapshot.initialized).toBe(true);
		expect(snapshot.head).toEqual({ ref: "refs/heads/main", oid: null });
		const { repoFor } = await import("../git-repo");
		const head = await (
			repoFor(TEST_USER.username, REPO_NAME).fs as unknown as {
				promises: {
					readFile(path: string, encoding: string): Promise<unknown>;
				};
			}
		).promises.readFile(
			`repos/${TEST_USER.username}/${REPO_NAME}/git/HEAD`,
			"utf8",
		);
		expect(head).toBe("ref: refs/heads/main\n");
	});

	it("seeds an initial commit directly (as the first push would)", async () => {
		const { createCommit } = await import("../git-write");

		const sha = await createCommit(TEST_USER.username, REPO_NAME, {
			branch: "main",
			message: "Initial commit",
			files: [{ path: "README.md", content: README_CONTENT }],
			author: { name: TEST_USER.name, email: TEST_USER.email },
		});

		expect(sha).toMatch(/^[0-9a-f]{40}$/);
	});

	it("rejects an anonymous clone of the private repo (no credentials)", async () => {
		await expect(
			gitClone(
				`${baseUrl}/${TEST_USER.username}/${REPO_NAME}.git`,
				`${ENV.cloneDir}-anon`,
			),
		).rejects.toThrow();
	});

	it("rejects a bad token", async () => {
		const url = `${baseUrl}/${TEST_USER.username}/${REPO_NAME}.git`;
		await expect(
			gitClone(url, `${ENV.cloneDir}-badtoken`, {
				username: TEST_USER.username,
				password: "pst_wrongtoken000000",
			}),
		).rejects.toThrow();
	});

	it("clones the private repo over HTTP using the user's PAT", async () => {
		const url = `${baseUrl}/${TEST_USER.username}/${REPO_NAME}.git`;
		await gitClone(url, ENV.cloneDir, {
			username: TEST_USER.username,
			password: PAT,
		});

		const readme = await nodeFs.readFile(`${ENV.cloneDir}/README.md`, "utf8");
		expect(readme).toBe(README_CONTENT);
	});

	it("pushes a new commit over HTTP with the PAT, straight into R2", async () => {
		await nodeFs.writeFile(`${ENV.cloneDir}/NOTES.md`, "pushed\n");
		await git.add({ fs, dir: ENV.cloneDir, filepath: "NOTES.md" });
		const pushedSha = await git.commit({
			fs,
			dir: ENV.cloneDir,
			message: "Add notes",
			author: { name: TEST_USER.name, email: TEST_USER.email },
		});

		// isomorphic-git's push always asks for (and demuxes) side-band-64k.
		const result = await git.push({
			fs,
			http: nodeHttpClient,
			dir: ENV.cloneDir,
			remote: "origin",
			ref: "main",
			onAuth: () => ({ username: TEST_USER.username, password: PAT }),
		});
		expect(result.ok).toBe(true);
		expect(result.refs["refs/heads/main"]?.ok).toBe(true);

		const prefix = `repos/${TEST_USER.username}/${REPO_NAME}/git/`;
		const { repoRefStore } = await import("../git-ref-store");
		expect(
			await repoRefStore(TEST_USER.username, REPO_NAME).getRef(
				"refs/heads/main",
			),
		).toBe(pushedSha);
		const { listRepoStorage } = await import("../git-fs");
		const packFiles = (await listRepoStorage(TEST_USER.username, REPO_NAME))
			.map((object) => object.key)
			.filter((key) => key.startsWith(`${prefix}objects/pack/`));
		expect(packFiles.some((key) => key.endsWith(".pack"))).toBe(true);
		expect(packFiles.some((key) => key.endsWith(".idx"))).toBe(true);

		const { getFileContent } = await import("../git-read");
		const content = await getFileContent(
			TEST_USER.username,
			REPO_NAME,
			"NOTES.md",
			"main",
		);
		expect(new TextDecoder().decode(content)).toBe("pushed\n");
	});

	it("a pushed 'Fixes #N' closes the issue and mentions add 'referenced' events", async () => {
		const { createIssue, getIssueByNumber } = await import("../issues");
		const { getTimeline } = await import("../timeline");
		const { findRepositoryByName } = await import("../repository-lookup");
		const repo = await findRepositoryByName(TEST_USER.username, REPO_NAME);
		if (!repo) throw new Error("repo missing");
		const fixed = await createIssue({
			data: { repoId: repo.id, title: "Broken" },
		});
		const related = await createIssue({
			data: { repoId: repo.id, title: "Related" },
		});

		await nodeFs.writeFile(`${ENV.cloneDir}/FIX.md`, "fix\n");
		await git.add({ fs, dir: ENV.cloneDir, filepath: "FIX.md" });
		const sha = await git.commit({
			fs,
			dir: ENV.cloneDir,
			message: `Fix the bug\n\nFixes #${fixed.number}, see also #${related.number}`,
			author: { name: TEST_USER.name, email: TEST_USER.email },
		});
		const result = await git.push({
			fs,
			http: nodeHttpClient,
			dir: ENV.cloneDir,
			remote: "origin",
			ref: "main",
			onAuth: () => ({ username: TEST_USER.username, password: PAT }),
		});
		expect(result.ok).toBe(true);

		const timeline = (number: number) =>
			getTimeline({ data: { repoId: repo.id, number } });
		const fixedEvents = await timeline(fixed.number);
		expect(fixedEvents.map((entry) => entry.event)).toEqual([
			"referenced",
			"closed",
		]);
		expect(fixedEvents[1]).toMatchObject({ commitSha: sha });
		expect((await timeline(related.number)).map((e) => e.event)).toEqual([
			"referenced",
		]);
		const after = await getIssueByNumber({
			data: {
				owner: TEST_USER.username,
				name: REPO_NAME,
				number: fixed.number,
			},
		});
		expect(after.status).toBe("closed");

		const { listUserActivity } = await import("../activity");
		const feed = await listUserActivity(TEST_USER.id, {
			includePrivate: true,
			limit: 20,
		});
		expect(feed).toContainEqual(
			expect.objectContaining({
				type: "issue",
				metadata: expect.objectContaining({
					number: fixed.number,
					action: "closed",
				}),
			}),
		);
	});

	it("a push to a non-default branch only references; re-pushing the commit adds nothing", async () => {
		const { createIssue, getIssueByNumber } = await import("../issues");
		const { getTimeline } = await import("../timeline");
		const { findRepositoryByName } = await import("../repository-lookup");
		const repo = await findRepositoryByName(TEST_USER.username, REPO_NAME);
		if (!repo) throw new Error("repo missing");
		const target = await createIssue({
			data: { repoId: repo.id, title: "Branch only" },
		});

		await git.branch({ fs, dir: ENV.cloneDir, ref: "topic", checkout: true });
		await nodeFs.writeFile(`${ENV.cloneDir}/TOPIC.md`, "topic\n");
		await git.add({ fs, dir: ENV.cloneDir, filepath: "TOPIC.md" });
		await git.commit({
			fs,
			dir: ENV.cloneDir,
			message: `Work on it\n\nFixes #${target.number}`,
			author: { name: TEST_USER.name, email: TEST_USER.email },
		});
		const push = async (remoteRef: string) => {
			const result = await git.push({
				fs,
				http: nodeHttpClient,
				dir: ENV.cloneDir,
				remote: "origin",
				ref: "topic",
				remoteRef,
				onAuth: () => ({ username: TEST_USER.username, password: PAT }),
			});
			expect(result.ok).toBe(true);
		};
		const timeline = () =>
			getTimeline({ data: { repoId: repo.id, number: target.number } });
		const status = () =>
			getIssueByNumber({
				data: {
					owner: TEST_USER.username,
					name: REPO_NAME,
					number: target.number,
				},
			}).then((issue) => issue.status);

		await push("topic");
		expect((await timeline()).map((e) => e.event)).toEqual(["referenced"]);
		expect(await status()).toBe("open");

		// The same commit on another branch is not new to the repository's refs
		// the second time around: still a single event.
		await push("topic2");
		await push("topic");
		expect((await timeline()).map((e) => e.event)).toEqual(["referenced"]);
		expect(await status()).toBe("open");

		await git.checkout({ fs, dir: ENV.cloneDir, ref: "main" });
	});

	it("deleting a pull request's head branch by push closes it with head_ref_deleted", async () => {
		const { createPullRequest } = await import("../pull-requests");
		const { getTimeline } = await import("../timeline");
		const { findRepositoryByName } = await import("../repository-lookup");
		const { findPullRequestById } = await import("../thread-store");
		const repo = await findRepositoryByName(TEST_USER.username, REPO_NAME);
		if (!repo) throw new Error("repo missing");
		const pr = await createPullRequest({
			data: {
				repoId: repo.id,
				title: "From topic2",
				sourceBranchName: "topic2",
				targetBranchName: "main",
			},
		});
		const result = await git.push({
			fs,
			http: nodeHttpClient,
			dir: ENV.cloneDir,
			remote: "origin",
			ref: "topic",
			remoteRef: "topic2",
			delete: true,
			onAuth: () => ({ username: TEST_USER.username, password: PAT }),
		});
		expect(result.ok).toBe(true);
		const timeline = await getTimeline({
			data: { repoId: repo.id, number: pr.number },
		});
		expect(timeline.map((e) => e.event)).toEqual([
			"head_ref_deleted",
			"closed",
		]);
		expect((await findPullRequestById(pr.id))?.status).toBe("closed");
	});

	it("renames the repository, moving its storage with it", async () => {
		const { updateRepository } = await import("../repositories");
		const { findRepositoryByName } = await import("../repository-lookup");
		const repo = await findRepositoryByName(TEST_USER.username, REPO_NAME);
		if (!repo) throw new Error("repo should exist before rename");

		await updateRepository({ data: { id: repo.id, name: RENAMED } });
		const { listRepoStorage } = await import("../git-fs");
		expect(await listRepoStorage(TEST_USER.username, REPO_NAME)).toHaveLength(
			0,
		);
		const { repoRefStore } = await import("../git-ref-store");
		const moved = await repoRefStore(TEST_USER.username, RENAMED).snapshot();
		expect(moved.initialized).toBe(true);
		expect(moved.head.ref).toBe("refs/heads/main");
		expect(
			await repoRefStore(TEST_USER.username, REPO_NAME).getRef(
				"refs/heads/main",
			),
		).toBeNull();

		const { getFileContent } = await import("../git-read");
		const content = await getFileContent(
			TEST_USER.username,
			RENAMED,
			"NOTES.md",
			"main",
		);
		expect(new TextDecoder().decode(content)).toBe("pushed\n");

		await updateRepository({ data: { id: repo.id, name: REPO_NAME } });
		expect(
			(await listRepoStorage(TEST_USER.username, REPO_NAME)).length,
		).toBeGreaterThan(0);
	});

	it("deletes the repository", async () => {
		const { deleteRepository } = await import("../repositories");
		const { findRepositoryByName } = await import("../repository-lookup");

		const repoBefore = await findRepositoryByName(
			TEST_USER.username,
			REPO_NAME,
		);
		if (!repoBefore) throw new Error("repo should exist before delete");

		await deleteRepository({ data: { id: repoBefore.id } });

		const repoAfter = await findRepositoryByName(TEST_USER.username, REPO_NAME);
		expect(repoAfter).toBeNull();

		const remaining = [...fakeS3.objects.keys()].filter((k) =>
			k.startsWith(`repos/${TEST_USER.username}/${REPO_NAME}/`),
		);
		expect(remaining).toHaveLength(0);
	});

	it("a subsequent clone attempt 404s once the repo is gone", async () => {
		const url = `${baseUrl}/${TEST_USER.username}/${REPO_NAME}.git`;
		await expect(
			gitClone(url, `${ENV.cloneDir}-postdelete`, {
				username: TEST_USER.username,
				password: PAT,
			}),
		).rejects.toThrow();
	});

	it("deletes the user (and cascades their token)", async () => {
		const { db } = await import("../../db");
		const { user } = await import("../../db/schema");
		const { eq } = await import("drizzle-orm");

		await db.delete(user).where(eq(user.id, TEST_USER.id));

		const remainingUser = await db.query.user.findFirst({
			where: { id: TEST_USER.id },
		});
		expect(remainingUser).toBeUndefined();

		const remainingTokens = await db.query.tokens.findFirst({
			where: { userId: TEST_USER.id },
		});
		expect(remainingTokens).toBeUndefined();
	});
});
