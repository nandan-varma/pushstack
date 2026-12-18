/**
 * Caps on what a writer may create per repository or pull request
 * (`MAX_*_PER_*` in `lib/limits.ts`). Refusing at the cap is a
 * `RepositoryCapacityError`, which the REST dispatcher answers with 422 (GitHub's
 * answer to a rejected create).
 */
import { withRepositoryLock } from "./git-repo-lock";

export class RepositoryCapacityError extends Error {}

/** Throws `message` when `held` has reached `max`. */
export function assertRepositoryCapacity(
	held: number,
	max: number,
	message: string,
): void {
	if (held >= max) throw new RepositoryCapacityError(message);
}

/**
 * Serialize capacity checks that span multiple writes. The namespace keeps
 * the lease independent of repository git writes.
 */
export function withRepositoryCapacityLock<T>(
	repoId: number,
	fn: () => Promise<T>,
): Promise<T> {
	return withRepositoryLock("@repository-capacity", String(repoId), fn);
}
