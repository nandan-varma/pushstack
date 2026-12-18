import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tanstack/react-start", () => import("@/test/server-test-utils"));

const requestWith = (cookie: string) =>
	new Request("https://pushstack.test/", { headers: { cookie } });
let currentRequest = requestWith("session=abc");
vi.mock("@tanstack/react-start/server", () => ({
	getRequest: () => currentRequest,
}));

const getSessionApiMock = vi.fn();
vi.mock("@/lib/auth", () => ({
	auth: { api: { getSession: getSessionApiMock } },
}));

describe("getSession", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		vi.resetModules();
		currentRequest = requestWith("session=abc");
	});

	it("returns the resolved session", async () => {
		getSessionApiMock.mockResolvedValueOnce({ user: { id: "u1" } });

		const { getSession } = await import("../auth-session");
		const result = await getSession();

		expect(result).toEqual({ user: { id: "u1" } });
	});

	it("skips Better Auth entirely when the request has no cookies", async () => {
		currentRequest = requestWith("");

		const { getSession } = await import("../auth-session");
		await expect(getSession()).resolves.toBeNull();
		expect(getSessionApiMock).not.toHaveBeenCalled();
	});

	it("shares one lookup among the calls of one request", async () => {
		getSessionApiMock.mockResolvedValueOnce({ user: { id: "u1" } });

		const { getSession } = await import("../auth-session");
		const [r1, r2] = await Promise.all([getSession(), getSession()]);

		expect(getSessionApiMock).toHaveBeenCalledTimes(1);
		expect(r1).toEqual({ user: { id: "u1" } });
		expect(r2).toEqual({ user: { id: "u1" } });
	});

	it("never shares a lookup between requests, even with the same cookie", async () => {
		getSessionApiMock
			.mockResolvedValueOnce({ user: { id: "u1" } })
			.mockResolvedValueOnce({ user: { id: "u1-again" } });

		const { getSession } = await import("../auth-session");
		expect(await getSession()).toEqual({ user: { id: "u1" } });
		expect(await getSession()).toEqual({ user: { id: "u1" } });
		currentRequest = requestWith("session=abc");
		expect(await getSession()).toEqual({ user: { id: "u1-again" } });
		expect(getSessionApiMock).toHaveBeenCalledTimes(2);
	});
});
