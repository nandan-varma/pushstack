/**
 * @vitest-environment node
 *
 * `GET /repos/{owner}/{repo}/readme`, which `gh repo view` reads: the first
 * README in `.github/`, the root, then `docs/`, as GitHub chooses it.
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

const { createUsers } = await import("../../test/app-harness");
const users = await createUsers("alice");
const { asToken, call, mintToken, post } = await import(
	"../../test/api-client"
);

let alice: string;

const put = (token: string, body: unknown) => ({
	...post(token, body),
	method: "PUT",
});
const decode = (content: string) =>
	Buffer.from(content.replace(/\n/g, ""), "base64").toString("utf8");

beforeAll(async () => {
	alice = await mintToken(users.alice, ["repo:write"]);
	await call("/user/repos", post(alice, { name: "proj", auto_init: true }));
	await call("/user/repos", post(alice, { name: "bare" }));
});

describe("GET /repos/{owner}/{repo}/readme", () => {
	it("returns the root README as a file entry", async () => {
		const res = await call("/repos/alice/proj/readme", asToken(alice));
		expect(res.status).toBe(200);
		expect(res.body).toMatchObject({
			type: "file",
			name: "README.md",
			path: "README.md",
			encoding: "base64",
		});
		expect(decode(res.body.content)).toContain("proj");
	});

	it("prefers .github/ over the root, and serves raw bytes", async () => {
		const written = await call(
			"/repos/alice/proj/contents/.github/readme.markdown",
			put(alice, {
				message: "Profile README",
				content: Buffer.from("# From .github\n").toString("base64"),
			}),
		);
		expect(written.status).toBe(201);
		const res = await call("/repos/alice/proj/readme", asToken(alice));
		expect(res.body.path).toBe(".github/readme.markdown");
		expect(decode(res.body.content)).toBe("# From .github\n");

		const raw = await fetchRaw("/repos/alice/proj/readme");
		expect(raw).toBe("# From .github\n");
	});

	it("reads at ref and 404s when there is no README", async () => {
		const tip = (await call("/repos/alice/proj/commits?per_page=1")).body[0];
		const first = (
			await call(`/repos/alice/proj/commits?sha=${tip.parents[0].sha}`)
		).body[0].sha;
		const atFirst = await call(`/repos/alice/proj/readme?ref=${first}`);
		expect(atFirst.body.path).toBe("README.md");
		expect((await call("/repos/alice/proj/readme?ref=nope")).status).toBe(404);
		expect((await call("/repos/alice/bare/readme")).status).toBe(404);
	});
});

async function fetchRaw(path: string): Promise<string> {
	const { handleApiRequest } = await import("../api");
	const response = await handleApiRequest(
		new Request(`http://localhost:3000/api/v3${path}`, {
			headers: { accept: "application/vnd.github.raw+json" },
		}),
	);
	expect(response.status).toBe(200);
	return response.text();
}
