/**
 * openpgp is ~825 KB and costs ~18 ms of module init, and only signature
 * verification and GPG key parsing need it. Loading it here on first use keeps
 * that work out of every cold start that never verifies anything. Only the
 * resolved module is cached: a pending import promise belongs to the request
 * that started it and must never be handed to another request.
 */
export type OpenPgp = typeof import("openpgp");

let loaded: OpenPgp | null = null;

export function openpgp(): Promise<OpenPgp> {
	if (loaded) return Promise.resolve(loaded);
	return import("openpgp").then((module) => {
		loaded = module;
		return module;
	});
}
