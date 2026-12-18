import { createServerFn } from "@tanstack/react-start";
import { getRequest } from "@tanstack/react-start/server";
import type { auth } from "@/lib/auth";

type Session = Awaited<ReturnType<typeof auth.api.getSession>>;

// A server-rendered page runs several server functions for one request, each
// asking for the session; they share one Better Auth lookup. Keyed by the
// request itself: a Worker request must never await another request's I/O.
const inFlight = new WeakMap<Request, Promise<Session>>();

export const getSession = createServerFn({ method: "GET" }).handler(
	async () => {
		const request = getRequest();
		const headers = request.headers;
		const cookie = headers.get("cookie") ?? "";
		// Public pages dominate anonymous traffic. With no Cookie header there
		// cannot be a Better Auth session, so importing and initializing Better
		// Auth (and letting it inspect the database) is pure critical-path work.
		// Return before either happens.
		if (cookie === "") return null;

		const existing = inFlight.get(request);
		if (existing) return existing;

		// Dynamic import (not a top-level import) so this handler — the only place
		// that needs the real `auth` instance — is the only thing that pulls it in.
		// A static top-level import would still show up in the client-side RPC stub
		// that TanStack Start generates for this file (the handler body is swapped
		// out client-side, but unused top-level imports aren't elided since the
		// bundler can't prove `lib/auth.ts`'s module-level side effects are safe to
		// drop), which would evaluate `lib/auth.ts` in the browser and throw on the
		// missing server-only BETTER_AUTH_SECRET.
		const promise = import("@/lib/auth").then(({ auth }) =>
			auth.api.getSession({ headers }),
		);
		inFlight.set(request, promise);
		return promise;
	},
);
