/**
 * @vitest-environment node
 *
 * Native-git smoke test: the real `git` CLI against the real smart-HTTP
 * route handlers at the clone URL (src/routes/$owner.$name.{info.refs,git-*}.ts)
 * on a loopback HTTP server, over
 * the real storage stack (git-fs.ts over an in-memory R2 binding), with an
 * in-memory Postgres (pglite) for the
 * app's own tables. Nothing here touches the network, a real database, or —
 * importantly — the user's own git configuration: every git invocation gets
 * a scratch HOME and GIT_CONFIG_GLOBAL, with system config disabled.
 *
 * Not part of `pnpm test` (the app's unit tests never depend on a native git
 * binary). Run with `pnpm smoke:git`.
 */
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const run = promisify(execFile);

vi.hoisted(() => {
	process.env.DATABASE_URL ??= "postgresql://test@localhost/test";
	process.env.BETTER_AUTH_SECRET ??=
		"test-better-auth-secret-with-32-plus-characters";
	process.env.BETTER_AUTH_URL ??= "http://localhost:3000";
});

vi.mock("#/db", async () => ({
	db: await (await import("../../src/test/pglite-db")).createTestDb(),
}));

vi.mock("#/lib/auth", () => ({
	auth: { api: { getSession: vi.fn(async () => null) } },
}));
vi.mock("@tanstack/react-start", () => import("@/test/server-test-utils"));

const { installTestR2 } = await import("../../src/test/cloudflare-workers");
const storageKeys = await installTestR2();
const { MAX_PUSH_BYTES } = await import("#/lib/limits");

const USER = {
	id: "smoke_user",
	username: "smoker",
	email: "smoke@example.com",
	name: "Smoke Tester",
};
vi.mock("#/server/session", () => ({
	getCurrentUser: vi.fn(async () => USER),
	getCurrentUserOptional: vi.fn(async () => USER),
}));

const PAT = "pst_smoketestpersonalaccesstoken0000";
const REPO = "smoke-repo";

let server: Server;
let remote: string;
let work: string;
let gitEnv: NodeJS.ProcessEnv;

/** Run git with an isolated config: never the user's own. */
async function git(cwd: string, ...args: string[]) {
	const { stdout, stderr } = await run("git", args, {
		cwd,
		env: gitEnv,
		maxBuffer: 64 * 1024 * 1024,
	});
	return { stdout: stdout.trim(), stderr: stderr.trim() };
}

async function gitFails(cwd: string, ...args: string[]): Promise<string> {
	try {
		await git(cwd, ...args);
	} catch (err) {
		const e = err as { stderr?: string; stdout?: string };
		return `${e.stdout ?? ""}\n${e.stderr ?? ""}`;
	}
	throw new Error(`git ${args.join(" ")} unexpectedly succeeded`);
}

async function commitFile(dir: string, file: string, content: string) {
	await writeFile(path.join(dir, file), content);
	await git(dir, "add", file);
	await git(dir, "commit", "-q", "-m", `edit ${file}`);
}

async function serverPackCount(): Promise<number> {
	return [...storageKeys.keys()].filter(
		(key) =>
			key.startsWith(`repos/${USER.username}/${REPO}/git/objects/pack/`) &&
			key.endsWith(".pack"),
	).length;
}

let gzipRequests = 0;

beforeAll(async () => {
	work = await mkdtemp(path.join(tmpdir(), "pushstack-smoke-"));
	const home = path.join(work, "home");
	await run("mkdir", ["-p", home]);
	const globalConfig = path.join(home, "gitconfig");
	await writeFile(
		globalConfig,
		[
			"[user]",
			"\tname = Smoke Tester",
			"\temail = smoke@example.com",
			"[init]",
			"\tdefaultBranch = main",
			"[protocol]",
			"\tversion = 0",
			"[advice]",
			"\tdetachedHead = false",
		].join("\n"),
	);
	gitEnv = {
		PATH: process.env.PATH,
		HOME: home,
		XDG_CONFIG_HOME: home,
		GIT_CONFIG_GLOBAL: globalConfig,
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_TERMINAL_PROMPT: "0",
		GIT_ASKPASS: "/usr/bin/false",
	};

	const { db } = await import("#/db");
	const { user } = await import("../../src/db/schema");
	const { tokens } = await import("../../src/db/app-schema");
	const { hashToken } = await import("#/lib/token-scopes");
	await db.insert(user).values({
		...USER,
		emailVerified: true,
		createdAt: new Date(),
		updatedAt: new Date(),
	});
	await db.insert(tokens).values({
		userId: USER.id,
		name: "smoke",
		tokenHash: await hashToken(PAT),
		scopes: ["repo:write"],
	});

	const { createRepository } = await import("#/server/repositories");
	await createRepository({ data: { name: REPO, visibility: "private" } });

	// The three smart-HTTP routes at the clone URL, keyed by their last segment.
	type Handler = (ctx: { request: Request }) => Promise<Response>;
	const handlerOf = (route: { options: unknown }, method: "GET" | "POST") =>
		(route.options as { server: { handlers: Record<string, Handler> } }).server
			.handlers[method];
	const handlers: Record<string, Handler> = {
		"GET refs": handlerOf(
			(await import("../../src/routes/$owner.$name.info.refs")).Route,
			"GET",
		),
		"POST git-upload-pack": handlerOf(
			(await import("../../src/routes/$owner.$name.git-upload-pack")).Route,
			"POST",
		),
		"POST git-receive-pack": handlerOf(
			(await import("../../src/routes/$owner.$name.git-receive-pack")).Route,
			"POST",
		),
	};

	server = createServer(async (req, res) => {
		if (req.headers["content-encoding"] === "gzip") gzipRequests++;
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(chunk as Buffer);
		const headers = new Headers();
		for (const [k, v] of Object.entries(req.headers)) {
			if (typeof v === "string") headers.set(k, v);
		}
		const request = new Request(`http://127.0.0.1${req.url}`, {
			method: req.method,
			headers,
			body:
				req.method === "GET" || req.method === "HEAD"
					? undefined
					: Buffer.concat(chunks),
		});
		const segment = new URL(request.url).pathname.split("/").pop();
		const handler = handlers[`${req.method} ${segment}`];
		const response = handler
			? await handler({ request })
			: new Response("Method not allowed", { status: 405 });
		res.writeHead(response.status, Object.fromEntries(response.headers));
		res.end(Buffer.from(await response.arrayBuffer()));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("no port");
	remote = `http://${USER.username}:${PAT}@127.0.0.1:${address.port}/${USER.username}/${REPO}.git`;
}, 60_000);

afterAll(async () => {
	await new Promise<void>((resolve) => server?.close(() => resolve()));
	if (work) await rm(work, { recursive: true, force: true });
});

describe("native git against the pushstack git endpoint", () => {
	it("clones an empty repository, then pushes its first commit", async () => {
		await git(work, "clone", "-q", remote, "a");
		const a = path.join(work, "a");
		await commitFile(a, "README.md", "# smoke\n");
		await git(a, "push", "-q", "origin", "main");
		const { stdout } = await git(work, "ls-remote", remote);
		expect(stdout).toMatch(/refs\/heads\/main/);
	}, 60_000);

	it("serves a full clone that passes fsck", async () => {
		await git(work, "clone", "-q", remote, "b");
		const b = path.join(work, "b");
		expect(await readFile(path.join(b, "README.md"), "utf8")).toBe("# smoke\n");
		await git(b, "fsck", "--full", "--strict");
	}, 60_000);

	it("accepts many incremental pushes, crossing the repack threshold", async () => {
		const a = path.join(work, "a");
		for (let i = 0; i < 6; i++) {
			await commitFile(a, `f${i}.txt`, `${i}\n`);
			await git(a, "push", "-q", "origin", "main");
		}
		expect(await serverPackCount()).toBeLessThan(4);
	}, 120_000);

	it("fetches incrementally into an older clone, consistently", async () => {
		const b = path.join(work, "b");
		await git(b, "pull", "-q", "--ff-only", "origin", "main");
		expect(await readFile(path.join(b, "f5.txt"), "utf8")).toBe("5\n");
		await git(b, "fsck", "--full", "--strict");
		const local = await git(b, "rev-parse", "HEAD");
		const { stdout } = await git(work, "ls-remote", remote, "refs/heads/main");
		expect(stdout.split("\t")[0]).toBe(local.stdout);
	}, 60_000);

	it("serves web-UI commits (packed writes) to fresh clones and fetches", async () => {
		const { createCommit } = await import("#/server/git-write");
		await createCommit(USER.username, REPO, {
			branch: "main",
			message: "Edit from the web UI",
			files: [{ path: "web/edit.txt", content: "from the web\n" }],
			author: { name: USER.name, email: USER.email },
		});
		await git(work, "clone", "-q", remote, "c");
		const c = path.join(work, "c");
		expect(await readFile(path.join(c, "web/edit.txt"), "utf8")).toBe(
			"from the web\n",
		);
		await git(c, "fsck", "--full", "--strict");

		const b = path.join(work, "b");
		await git(b, "pull", "-q", "--ff-only", "origin", "main");
		expect(await readFile(path.join(b, "web/edit.txt"), "utf8")).toBe(
			"from the web\n",
		);
	}, 60_000);

	it("rejects a non-fast-forward push, but accepts it forced", async () => {
		const c = path.join(work, "c");
		const a = path.join(work, "a");
		// `a` is behind the web commit; its next push isn't a fast-forward.
		await commitFile(a, "diverged.txt", "x\n");
		const out = await gitFails(a, "push", "origin", "main");
		expect(out).toMatch(/rejected|fetch first|non-fast-forward/);
		await git(a, "push", "-q", "--force", "origin", "main");
		await git(c, "fetch", "-q", "origin");
		const { stdout } = await git(c, "rev-parse", "origin/main");
		expect(stdout).toBe((await git(a, "rev-parse", "HEAD")).stdout);
	}, 60_000);

	it("creates and deletes branches and tags over the wire", async () => {
		const a = path.join(work, "a");
		await git(a, "checkout", "-q", "-b", "feature");
		await commitFile(a, "feature.txt", "feature\n");
		await git(a, "push", "-q", "origin", "feature");
		await git(a, "tag", "-a", "v1.0", "-m", "release");
		await git(a, "push", "-q", "origin", "v1.0");
		let refs = (await git(work, "ls-remote", remote)).stdout;
		expect(refs).toMatch(/refs\/heads\/feature/);
		expect(refs).toMatch(/refs\/tags\/v1\.0/);

		await git(work, "clone", "-q", "--branch", "v1.0", remote, "tagged");
		expect(
			await readFile(path.join(work, "tagged", "feature.txt"), "utf8"),
		).toBe("feature\n");

		await git(a, "push", "-q", "origin", "--delete", "feature");
		refs = (await git(work, "ls-remote", remote)).stdout;
		expect(refs).not.toMatch(/refs\/heads\/feature/);
	}, 60_000);

	it("refuses to delete the default branch", async () => {
		const a = path.join(work, "a");
		const out = await gitFails(a, "push", "origin", "--delete", "main");
		expect(out).toMatch(/deletion of the current branch prohibited/);
	}, 60_000);

	it("merges a diverged branch (object-level) and serves the merge commit", async () => {
		const a = path.join(work, "a");
		await git(a, "checkout", "-q", "main");
		await git(a, "pull", "-q", "--ff-only", "origin", "main");
		await git(a, "checkout", "-q", "-b", "topic");
		await commitFile(a, "topic.txt", "topic\n");
		await git(a, "push", "-q", "origin", "topic");
		await git(a, "checkout", "-q", "main");
		await commitFile(a, "main-only.txt", "main\n");
		await git(a, "push", "-q", "origin", "main");

		const { mergeBranches } = await import("#/server/git-write");
		const merged = await mergeBranches(USER.username, REPO, "topic", "main", {
			method: "merge",
			message: "Merge topic",
			authorName: USER.name,
			authorEmail: USER.email,
		});
		expect(merged.success).toBe(true);

		await git(a, "pull", "-q", "--ff-only", "origin", "main");
		const parents = (
			await git(a, "rev-list", "--parents", "-n", "1", "HEAD")
		).stdout.split(" ");
		expect(parents).toHaveLength(3);
		expect(await readFile(path.join(a, "topic.txt"), "utf8")).toBe("topic\n");
		await git(a, "fsck", "--full", "--strict");
	}, 60_000);

	it("clones many distinct refs with a gzip-compressed negotiation", async () => {
		const a = path.join(work, "a");
		const tree = (await git(a, "rev-parse", "HEAD^{tree}")).stdout.trim();
		const parent = (await git(a, "rev-parse", "HEAD")).stdout.trim();
		for (let i = 0; i < 25; i++) {
			const oid = (
				await git(a, "commit-tree", tree, "-p", parent, "-m", `gzip ref ${i}`)
			).stdout.trim();
			await git(a, "update-ref", `refs/heads/gzip-${i}`, oid);
		}
		await git(a, "push", "-q", "origin", "--all");
		const before = gzipRequests;
		await git(work, "clone", "-q", "--bare", remote, "many-refs.git");
		expect(gzipRequests).toBeGreaterThan(before);
		const clone = path.join(work, "many-refs.git");
		expect(
			(
				await git(
					clone,
					"for-each-ref",
					"--format=%(refname)",
					"refs/heads/gzip-*",
				)
			).stdout
				.trim()
				.split("\n"),
		).toHaveLength(25);
		await git(clone, "fsck", "--full", "--strict");
	}, 60_000);

	it("rejects a bad token", async () => {
		const bad = remote.replace(PAT, "pst_wrongwrongwrongwrongwrong0000");
		const out = await gitFails(work, "ls-remote", bad);
		expect(out).toMatch(/401|Authentication failed|could not read/i);
	}, 30_000);

	it("pushes, recursively clones, updates, and repacks private nested submodules", async () => {
		const { createRepository, updateRepository } = await import(
			"#/server/repositories"
		);
		const { getFileView, getCommitDiff } = await import("#/server/git-read");
		const { createCommit } = await import("#/server/git-write");
		const { repackRepositoryNow } = await import("#/server/git-repo");
		const repoNames = ["module-leaf", "module-lib", "module-parent"];
		const url = (name: string) => remote.replace(`${REPO}.git`, `${name}.git`);
		let parentId = 0;
		for (const name of repoNames) {
			const row = await createRepository({
				data: { name, visibility: "private" },
			});
			if (name === "module-parent") parentId = row.id;
		}
		await git(work, "clone", "-q", url("module-leaf"), "leaf");
		const leaf = path.join(work, "leaf");
		await commitFile(leaf, "leaf.txt", "first leaf\n");
		await git(leaf, "push", "-q", "origin", "main");
		await git(work, "clone", "-q", url("module-lib"), "lib");
		const lib = path.join(work, "lib");
		await git(lib, "submodule", "add", "../module-leaf.git", "nested");
		await git(lib, "commit", "-qm", "Add nested submodule");
		await git(lib, "push", "-q", "origin", "main");
		await git(work, "clone", "-q", url("module-parent"), "parent");
		const parent = path.join(work, "parent");
		await git(parent, "submodule", "add", "../module-lib.git", "vendor/lib");
		await git(parent, "commit", "-qm", "Add submodule");
		await git(parent, "push", "-q", "origin", "main");
		await git(
			work,
			"clone",
			"-q",
			"--recurse-submodules",
			url("module-parent"),
			"recursive",
		);
		const clone = path.join(work, "recursive");
		expect(
			await readFile(path.join(clone, "vendor/lib/nested/leaf.txt"), "utf8"),
		).toBe("first leaf\n");
		await git(clone, "fsck", "--full", "--strict");
		await git(path.join(clone, "vendor/lib"), "fsck", "--full", "--strict");
		const initial = (await git(parent, "rev-parse", "HEAD")).stdout;
		const oldPointer = (await git(lib, "rev-parse", "HEAD")).stdout;
		expect(
			await getFileView(USER.username, "module-parent", "main", "vendor/lib"),
		).toEqual({ kind: "submodule", oid: oldPointer, url: "../module-lib.git" });
		await commitFile(leaf, "leaf.txt", "updated leaf\n");
		await git(leaf, "push", "-q", "origin", "main");
		await git(
			path.join(lib, "nested"),
			"pull",
			"-q",
			"--ff-only",
			"origin",
			"main",
		);
		await git(lib, "add", "nested");
		await git(lib, "commit", "-qm", "Update nested pointer");
		await git(lib, "push", "-q", "origin", "main");
		await git(
			path.join(parent, "vendor/lib"),
			"pull",
			"-q",
			"--ff-only",
			"origin",
			"main",
		);
		await git(parent, "add", "vendor/lib");
		await git(parent, "commit", "-qm", "Update submodule pointer");
		await git(parent, "push", "-q", "origin", "main");
		const updated = (await git(parent, "rev-parse", "HEAD")).stdout;
		expect(
			(await getCommitDiff(USER.username, "module-parent", updated)).files,
		).toContainEqual(
			expect.objectContaining({
				path: "vendor/lib",
				kind: "submodule",
				oldEntry: expect.objectContaining({ oid: oldPointer }),
			}),
		);
		await git(clone, "pull", "-q", "--ff-only", "origin", "main");
		await git(clone, "submodule", "update", "--init", "--recursive");
		expect(
			await readFile(path.join(clone, "vendor/lib/nested/leaf.txt"), "utf8"),
		).toBe("updated leaf\n");
		await createCommit(USER.username, "module-parent", {
			branch: "main",
			message: "Web edit beside submodule",
			files: [{ path: "README.md", content: "parent" }],
			author: { name: USER.name, email: USER.email },
		});
		for (const name of repoNames)
			await repackRepositoryNow(USER.username, name);
		await git(
			work,
			"clone",
			"-q",
			"--recurse-submodules",
			url("module-parent"),
			"repacked-modules",
		);
		expect(
			await readFile(
				path.join(work, "repacked-modules/vendor/lib/nested/leaf.txt"),
				"utf8",
			),
		).toBe("updated leaf\n");
		expect(
			await getFileView(USER.username, "module-parent", initial, "vendor/lib"),
		).toEqual({ kind: "submodule", oid: oldPointer, url: "../module-lib.git" });
		const anonymous = url("module-parent").replace(
			`${USER.username}:${PAT}@`,
			"",
		);
		expect(
			await gitFails(
				work,
				"clone",
				"-q",
				"--recurse-submodules",
				anonymous,
				"denied-modules",
			),
		).toMatch(/401|Authentication failed|could not read/i);
		await updateRepository({ data: { id: parentId, visibility: "public" } });
		await git(work, "clone", "-q", anonymous, "public-parent-only");
		const denied = await gitFails(
			work,
			"clone",
			"-q",
			"--recurse-submodules",
			anonymous,
			"private-child-denied",
		);
		expect(denied).toMatch(/module-lib|vendor\/lib/);
		expect(denied).toMatch(/401|Authentication failed|could not read/i);
		await git(
			work,
			"-c",
			`http.extraHeader=Authorization: Basic ${btoa(`${USER.username}:${PAT}`)}`,
			"clone",
			"-q",
			"--recurse-submodules",
			anonymous,
			"public-parent-with-token",
		);
		expect(
			await readFile(
				path.join(work, "public-parent-with-token/vendor/lib/nested/leaf.txt"),
				"utf8",
			),
		).toBe("updated leaf\n");
	}, 120_000);

	it("refuses a force push and a deletion on a protected branch (GH006)", async () => {
		const { findRepositoryByName } = await import("#/server/repository-lookup");
		const { writeBranchProtection } = await import(
			"#/server/branch-protection-store"
		);
		const repository = await findRepositoryByName(USER.username, REPO);
		if (!repository) throw new Error("fixture missing");
		const protect = (pattern: string) =>
			writeBranchProtection(repository.id, pattern, {
				requiresPullRequest: true,
				requiredApprovingReviewCount: 0,
				dismissStaleReviews: false,
				requireCodeOwnerReviews: false,
				requiredStatusChecksStrict: null,
				enforceAdmins: true,
				allowForcePushes: false,
				allowDeletions: false,
				statusChecks: [],
			});
		await protect("main");

		const a = path.join(work, "a");
		await git(a, "fetch", "-q", "origin");
		const before = (await git(work, "ls-remote", remote, "refs/heads/main"))
			.stdout;
		// A sibling of the remote tip: not a fast-forward, so a force push.
		const base = (await git(a, "rev-parse", "origin/main~1")).stdout.trim();
		await git(a, "checkout", "-q", "-B", "main", base);
		await commitFile(a, "rewritten.txt", "rewritten\n");
		const rewritten = (await git(a, "rev-parse", "HEAD")).stdout.trim();
		const forced = await gitFails(a, "push", "--force", "origin", "main");
		expect(forced).toContain(
			"remote: error: GH006: Protected branch update failed for refs/heads/main.",
		);
		expect(forced).toContain(
			"remote: error: Cannot force-push to a protected branch.",
		);
		expect(forced).toContain(
			"! [remote rejected] main -> main (protected branch hook declined)",
		);
		expect(
			(await git(work, "ls-remote", remote, "refs/heads/main")).stdout,
		).toBe(before);

		// The same push also creates an unprotected branch, which still applies.
		const mixed = await gitFails(
			a,
			"push",
			"--force",
			"origin",
			"main",
			`${rewritten}:refs/heads/survivor`,
		);
		expect(mixed).toContain("! [remote rejected] main -> main");
		expect((await git(work, "ls-remote", remote)).stdout).toMatch(
			/refs\/heads\/survivor/,
		);

		// An unprotected branch takes the same forced update.
		await git(a, "checkout", "-q", "-B", "loose", base);
		await commitFile(a, "loose.txt", "loose\n");
		const loose = (await git(a, "rev-parse", "HEAD")).stdout.trim();
		await git(a, "push", "-q", "--force", "origin", "loose");

		await git(a, "push", "-q", "origin", `${loose}:refs/heads/guarded`);
		await protect("guarded");
		const deleted = await gitFails(a, "push", "origin", "--delete", "guarded");
		expect(deleted).toContain(
			"remote: error: GH006: Protected branch update failed for refs/heads/guarded.",
		);
		expect(deleted).toContain(
			"remote: error: Cannot delete a protected branch.",
		);
		expect((await git(work, "ls-remote", remote)).stdout).toMatch(
			/refs\/heads\/guarded/,
		);
	}, 120_000);

	it("refuses a push over the size limit, telling the client why", async () => {
		const a = path.join(work, "a");
		await git(a, "checkout", "-q", "-b", "toobig");
		// Random bytes do not compress, so the pack is as large as the file.
		await writeFile(
			path.join(a, "big.bin"),
			randomBytes(MAX_PUSH_BYTES + 1024 * 1024),
		);
		await git(a, "add", "big.bin");
		await git(a, "commit", "-q", "-m", "too big");
		const before = [...storageKeys.keys()].filter((key) =>
			key.startsWith(`repos/${USER.username}/${REPO}/git/`),
		);
		const out = await gitFails(a, "push", "origin", "toobig");
		expect(out).toMatch(/remote: error: push exceeds the 32 MiB limit/);
		expect((await git(work, "ls-remote", remote)).stdout).not.toMatch(
			/refs\/heads\/toobig/,
		);
		// A refused push leaves nothing behind in the repository.
		expect(
			[...storageKeys.keys()].filter((key) =>
				key.startsWith(`repos/${USER.username}/${REPO}/git/`),
			),
		).toEqual(before);
		await git(a, "checkout", "-q", "main");
	}, 120_000);

	it("never wrote a loose object to storage", () => {
		const loose = [...storageKeys.keys()].filter((key) =>
			/\/objects\/[0-9a-f]{2}\/[0-9a-f]{38}$/.test(key),
		);
		expect(loose).toEqual([]);
	});
});
