/**
 * Each request's repository handles: `repoFor` makes one per repository and
 * kind, so a request lists its packs and snapshots its refs once.
 */
import type { Repo } from "git-fs-s3/ops";
import type { RepoKind } from "./git-storage-naming";
import { requestScope } from "./perf-log";

const handles = new WeakMap<object, Map<string, Repo>>();

const keyOf = (ownerKey: string, repoName: string, kind: RepoKind) =>
	`${kind}\0${ownerKey}/${repoName}`;

/** This request's handle for the repository, made by `create` on first use. */
export function requestRepo(
	ownerKey: string,
	repoName: string,
	kind: RepoKind,
	create: () => Repo,
): Repo {
	const scope = requestScope();
	if (!scope) return create();
	let repos = handles.get(scope);
	if (!repos) {
		repos = new Map();
		handles.set(scope, repos);
	}
	const key = keyOf(ownerKey, repoName, kind);
	let repo = repos.get(key);
	if (!repo) {
		repo = create();
		repos.set(key, repo);
	}
	return repo;
}

/** Drop this request's handles for the repository and its wiki. */
export function forgetRequestRepos(ownerKey: string, repoName: string): void {
	const scope = requestScope();
	if (!scope) return;
	const repos = handles.get(scope);
	for (const kind of ["repo", "wiki"] as const) {
		repos?.delete(keyOf(ownerKey, repoName, kind));
	}
}
