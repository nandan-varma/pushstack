import { GitEdgeError, rebaseable } from "git-edge";
import {
	GitObjectNotFoundError,
	GitPathNotFoundError,
	getObjectSize,
	getObjectSizes,
	isNotFoundError,
} from "git-fs-s3";
import {
	type AheadBehind,
	BANNER_WALK_DEPTH,
	BlameLimitError,
	type BlameResult,
	type CommitInfo,
	type CommitSummary,
	countAheadBehind,
	type DiffResult,
	type FileHistoryResult,
	getBlob,
	getDiffBetweenRefs,
	getDirectDiffBetweenRefs,
	getMergeBaseOid,
	getSubmodules,
	getTreeFromRef,
	HISTORY_WALK_DEPTH,
	listBranches,
	listBranchPage,
	listTagPage,
	listTags,
	listTreeEntries,
	type OpsHooks,
	getBlame as opsGetBlame,
	getCommit as opsGetCommit,
	getCommitDiff as opsGetCommitDiff,
	getCommitHistory as opsGetCommitHistory,
	getCommitLog as opsGetCommitLog,
	getFileContent as opsGetFileContent,
	getFileHistory as opsGetFileHistory,
	getLastCommitsForTree as opsGetLastCommitsForTree,
	type Repo,
	resolveCommit,
	resolveCommitOid,
	summarizeCommit,
	type TreeEntry,
} from "git-fs-s3/ops";
import git from "isomorphic-git";
import { type FileView, MAX_INLINE_TEXT_BYTES } from "#/lib/file-view";
import {
	MAX_ARCHIVE_BYTES,
	MAX_ARCHIVE_ENTRIES,
	MAX_ARCHIVE_PATH_BYTES,
	MAX_HISTORY_WALK,
	MAX_RAW_BYTES,
} from "#/lib/limits";
import { opsHooksFor } from "./git-cache";
import { repoFor } from "./git-repo";

export { BANNER_WALK_DEPTH };

export function getFileContent(
	ownerKey: string,
	repoName: string,
	filePath: string,
	ref: string,
): Promise<Uint8Array> {
	return opsGetFileContent(
		repoFor(ownerKey, repoName),
		filePath,
		ref,
		opsHooksFor(ownerKey, repoName),
	);
}

async function findFileEntry(
	repo: Repo,
	ref: string,
	filePath: string,
	hooks: OpsHooks,
): Promise<{ entry: TreeEntry | undefined; commitOid: string }> {
	const { oid: commitOid } = await resolveCommit(repo, ref);
	const slash = filePath.lastIndexOf("/");
	const parentPath = slash === -1 ? "" : filePath.slice(0, slash);
	const entries = await getTreeFromRef(
		repo,
		{ ref: commitOid, treePath: parentPath },
		hooks,
	);
	return { entry: entries.find((entry) => entry.path === filePath), commitOid };
}

export async function getEntryOid(
	ownerKey: string,
	repoName: string,
	ref: string,
	filePath: string,
): Promise<string | null> {
	const { entry } = await findFileEntry(
		repoFor(ownerKey, repoName),
		ref,
		filePath,
		opsHooksFor(ownerKey, repoName),
	);
	return entry?.oid ?? null;
}

export async function getFileView(
	ownerKey: string,
	repoName: string,
	ref: string,
	filePath: string,
): Promise<FileView> {
	const repo = repoFor(ownerKey, repoName);
	const hooks = opsHooksFor(ownerKey, repoName);
	if (hooks.prefetch) await hooks.prefetch();
	const { entry, commitOid } = await findFileEntry(repo, ref, filePath, hooks);
	if (entry?.type === "commit") {
		const modules = await getSubmodules(repo, commitOid);
		return {
			kind: "submodule",
			oid: entry.oid,
			url: modules.find((m) => m.path === filePath)?.url ?? null,
		};
	}
	if (entry?.type !== "blob")
		throw new GitPathNotFoundError(`File not found: ${filePath}`);
	// Ask the object's pack entry for its size first: a blob over the inline
	// limit is never inflated just to be rejected. `null` means the size isn't
	// available (a loose object, or a store without range reads), in which case
	// the read below decides and its own check still applies.
	const packedSize = await getObjectSize(repo, entry.oid);
	if (packedSize !== null && packedSize > MAX_INLINE_TEXT_BYTES) {
		return { kind: "too-large", size: packedSize };
	}
	const bytes = await getBlob(repo, entry.oid);
	const size = bytes.byteLength;
	// git's own heuristic: a NUL byte means binary.
	if (bytes.includes(0)) return { kind: "binary", size };
	if (size > MAX_INLINE_TEXT_BYTES) return { kind: "too-large", size };
	return { kind: "text", size, content: new TextDecoder().decode(bytes) };
}

export type RawFileResult =
	{ kind: "bytes"; bytes: Uint8Array } | { kind: "too-large"; size: number };

/**
 * A file's exact bytes at a revision — or the fact that it exceeds
 * {@link MAX_RAW_BYTES}. The size is read from the object's pack entry *before*
 * anything is inflated, so an oversized file is refused without ever being
 * materialised; the raw file route streams from memory, so whatever reaches it is held
 * in the function's heap.
 *
 * A `null` size (a loose object, or a store without range reads) falls through
 * to reading, which is what every object did before this existed.
 */
export async function getRawFileContent(
	ownerKey: string,
	repoName: string,
	ref: string,
	filePath: string,
): Promise<RawFileResult> {
	const repo = repoFor(ownerKey, repoName);
	const hooks = opsHooksFor(ownerKey, repoName);
	const { entry } = await findFileEntry(repo, ref, filePath, hooks);
	if (entry?.type !== "blob") {
		throw new GitPathNotFoundError(`File not found: ${filePath}`);
	}
	const knownSize = await getObjectSize(repo, entry.oid);
	if (knownSize !== null && knownSize > MAX_RAW_BYTES) {
		return { kind: "too-large", size: knownSize };
	}
	return { kind: "bytes", bytes: await getBlob(repo, entry.oid) };
}

/** A source archive would exceed {@link MAX_ARCHIVE_ENTRIES} or {@link MAX_ARCHIVE_BYTES}. */
export class ArchiveLimitError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ArchiveLimitError";
	}
}

/** An entry name that is safe to extract: one real path component, not `.git`. */
export function isSafeArchiveName(name: string): boolean {
	return !(
		name === "" ||
		name === "." ||
		name === ".." ||
		name.toLowerCase() === ".git" ||
		/[/\\\0]/.test(name)
	);
}

export interface ArchiveNode {
	path: string;
	kind: "file" | "symlink" | "dir";
	executable: boolean;
	oid: string;
}

export interface ArchivePlan {
	commitSha: string;
	/** Commit time, seconds since the epoch. */
	mtime: number;
	/** Directories, files and symlinks in tree order (a directory before its contents). */
	nodes: ArchiveNode[];
	/**
	 * A blob's bytes, read through the repository handle the plan was made
	 * with: an archive streams after its request handler returns, outside the
	 * request scope that would otherwise share one pack listing.
	 */
	readBlob(oid: string): Promise<Uint8Array>;
}

/**
 * The entries of a source archive of `rev`'s commit, found by walking its
 * trees (no blob is read): the paths and oids a streamed archive then reads
 * one at a time. Bounded by entry count and by the blobs' packed sizes before
 * anything is built; a blob whose size is unknown is counted as it is read
 * (`ArchivePlan.readBlob`). Submodule pointers become empty directories, as
 * in `git archive`, and nothing is fetched for them.
 */
export async function planArchive(
	ownerKey: string,
	repoName: string,
	rev: string,
): Promise<ArchivePlan> {
	const repo = repoFor(ownerKey, repoName);
	const { oid: commitSha, commit } = await opsGetCommit(
		repo,
		await resolveCommitOid(repo, rev),
	);
	const nodes: ArchiveNode[] = [];
	const blobs: string[] = [];
	const visit = async (treeOid: string, prefix: string): Promise<void> => {
		for (const entry of await listTreeEntries(repo, treeOid, prefix)) {
			// A crafted tree can name an entry that would extract outside the
			// archive's directory (`..`, a separator) or overwrite `.git`.
			if (
				!isSafeArchiveName(entry.path.slice(prefix ? prefix.length + 1 : 0))
			) {
				continue;
			}
			if (
				new TextEncoder().encode(entry.path).byteLength > MAX_ARCHIVE_PATH_BYTES
			) {
				throw new ArchiveLimitError(
					`A path is longer than ${MAX_ARCHIVE_PATH_BYTES} bytes. Use git clone.`,
				);
			}
			if (nodes.length >= MAX_ARCHIVE_ENTRIES) {
				throw new ArchiveLimitError(
					`Repository has more than ${MAX_ARCHIVE_ENTRIES} entries. Use git clone.`,
				);
			}
			if (entry.type === "tree") {
				nodes.push({
					path: entry.path,
					kind: "dir",
					executable: false,
					oid: entry.oid,
				});
				await visit(entry.oid, entry.path);
			} else if (entry.type === "commit") {
				nodes.push({
					path: entry.path,
					kind: "dir",
					executable: false,
					oid: entry.oid,
				});
			} else {
				blobs.push(entry.oid);
				nodes.push({
					path: entry.path,
					kind: entry.mode === "120000" ? "symlink" : "file",
					executable: entry.mode === "100755",
					oid: entry.oid,
				});
			}
		}
	};
	await visit(commit.tree, "");
	const sizes = await getObjectSizes(repo, [...new Set(blobs)]);
	let total = 0;
	for (const blob of blobs) {
		const size = sizes.get(blob) ?? 0;
		if (size > MAX_RAW_BYTES) {
			throw new ArchiveLimitError(
				`A file is larger than ${MAX_RAW_BYTES} bytes. Use git clone.`,
			);
		}
		total += size;
		if (total > MAX_ARCHIVE_BYTES) {
			throw new ArchiveLimitError(
				`Repository is larger than ${MAX_ARCHIVE_BYTES} bytes. Use git clone.`,
			);
		}
	}
	// Bounds blobs whose size was unknown while planning.
	let remaining = MAX_ARCHIVE_BYTES;
	const readBlob = async (oid: string): Promise<Uint8Array> => {
		const bytes = await getBlob(repo, oid);
		remaining -= bytes.byteLength;
		if (bytes.byteLength > MAX_RAW_BYTES || remaining < 0) {
			throw new ArchiveLimitError(
				"Archive exceeds its size limit. Use git clone.",
			);
		}
		return bytes;
	};
	return { commitSha, mtime: commit.committer.timestamp, nodes, readBlob };
}

/**
 * One commit by sha, branch, tag, `HEAD` or abbreviated sha. The revision is
 * resolved to an oid first and the commit read by that oid, so a moving
 * branch tip is never cached as if it were the commit.
 */
export async function getCommit(
	ownerKey: string,
	repoName: string,
	rev: string,
): Promise<CommitInfo> {
	const repo = repoFor(ownerKey, repoName);
	return opsGetCommit(repo, await resolveCommitOid(repo, rev));
}

export function getCommitLog(
	ownerKey: string,
	repoName: string,
	ref: string,
	depth = 50,
): Promise<CommitInfo[]> {
	return opsGetCommitLog(
		repoFor(ownerKey, repoName),
		{ ref, depth },
		opsHooksFor(ownerKey, repoName),
	);
}

export function getCommitHistory(
	ownerKey: string,
	repoName: string,
	ref: string,
	limit = 50,
	skip = 0,
): Promise<CommitInfo[]> {
	// git-fs-s3 reads `limit + skip` commits for one page, so `skip` is what
	// makes this walk cost grow with input. The server functions already bound
	// it (git-ref-name.ts's callers); clamping here too keeps the walk bounded
	// for any future caller that doesn't.
	const boundedSkip = Math.max(0, Math.min(skip, MAX_HISTORY_WALK - limit));
	return opsGetCommitHistory(
		repoFor(ownerKey, repoName),
		{ ref, limit, skip: boundedSkip },
		opsHooksFor(ownerKey, repoName),
	);
}

export function getTree(
	ownerKey: string,
	repoName: string,
	ref: string,
	treePath = "",
): Promise<TreeEntry[]> {
	return getTreeFromRef(
		repoFor(ownerKey, repoName),
		{ ref, treePath },
		opsHooksFor(ownerKey, repoName),
	);
}

export async function getRepositoryTreeData(
	ownerKey: string,
	repoName: string,
	ref: string,
	treePath = "",
) {
	const repo = repoFor(ownerKey, repoName);
	const hooks = opsHooksFor(ownerKey, repoName);
	const [branches, page] = await Promise.all([
		listBranches(repo),
		Promise.all([
			getTreeFromRef(repo, { ref, treePath }, hooks),
			opsGetCommitHistory(repo, { ref, limit: 1 }, hooks),
		]).then(
			([files, commits]) => ({ ok: true as const, files, commits }),
			(error: unknown) => ({ ok: false as const, error }),
		),
	]);
	if (page.ok) {
		return { branches, files: page.files, latestCommit: page.commits[0] };
	}
	// A repository nobody has pushed to yet has no branch to read: an empty
	// page (the UI shows setup instructions), not a 404 for the default branch.
	if (branches.length === 0 && isNotFoundError(page.error)) {
		const files: Awaited<ReturnType<typeof getTreeFromRef>> = [];
		return { branches, files, latestCommit: undefined };
	}
	throw page.error;
}

export function getBranches(ownerKey: string, repoName: string) {
	return listBranches(repoFor(ownerKey, repoName));
}

export function getBranchPage(
	ownerKey: string,
	repoName: string,
	page: { offset: number; limit: number },
) {
	return listBranchPage(repoFor(ownerKey, repoName), page);
}

export function getTagPage(
	ownerKey: string,
	repoName: string,
	page: { offset: number; limit: number; descending?: boolean },
) {
	return listTagPage(repoFor(ownerKey, repoName), page);
}

/** Commits read per branch when counting it against the default branch. */
const AHEAD_BEHIND_LIMIT = 500;

export interface BranchRow {
	name: string;
	isDefault: boolean;
	commit: CommitSummary;
	/** Against the default branch; null for the default branch itself. */
	aheadBehind: AheadBehind | null;
}

/**
 * The web branches page: the default branch first, then the rest by name,
 * filtered by a case-insensitive substring. Every tip comes from the one ref
 * snapshot; only the page's commits are read and counted.
 */
export async function getBranchRows(
	ownerKey: string,
	repoName: string,
	page: { offset: number; limit: number; query: string },
): Promise<{ total: number; rows: BranchRow[] }> {
	const repo = repoFor(ownerKey, repoName);
	const hooks = opsHooksFor(ownerKey, repoName);
	const all = await listBranches(repo);
	const defaultBranch = all.find((branch) => branch.isDefault);
	const query = page.query.toLowerCase();
	const matching = all
		.filter((branch) => branch.name.toLowerCase().includes(query))
		.sort((a, b) => Number(b.isDefault) - Number(a.isDefault));
	const rows = await Promise.all(
		matching
			.slice(page.offset, page.offset + page.limit)
			.map(async (branch): Promise<BranchRow> => {
				const [info, aheadBehind] = await Promise.all([
					opsGetCommit(repo, branch.commit),
					defaultBranch && !branch.isDefault
						? countAheadBehind(repo, defaultBranch.commit, branch.commit, {
								limit: AHEAD_BEHIND_LIMIT,
								hooks,
							})
						: null,
				]);
				return {
					name: branch.name,
					isDefault: branch.isDefault,
					commit: summarizeCommit(info),
					aheadBehind,
				};
			}),
	);
	return { total: matching.length, rows };
}

export interface TagRow {
	name: string;
	commit: CommitSummary;
}

/** The web tags page: newest version first, only the page's commits read. */
export async function getTagRows(
	ownerKey: string,
	repoName: string,
	page: { offset: number; limit: number },
): Promise<{ total: number; rows: TagRow[] }> {
	const repo = repoFor(ownerKey, repoName);
	const { total, tags } = await listTagPage(repo, {
		...page,
		descending: true,
	});
	const rows = await Promise.all(
		tags.map(async (tag) => ({
			name: tag.name,
			commit: summarizeCommit(await opsGetCommit(repo, tag.commit)),
		})),
	);
	return { total, rows };
}

export function getTags(ownerKey: string, repoName: string) {
	return listTags(repoFor(ownerKey, repoName));
}

export function getLastCommitsForTree(
	ownerKey: string,
	repoName: string,
	ref: string,
	treePath: string,
): Promise<Record<string, CommitSummary>> {
	return opsGetLastCommitsForTree(
		repoFor(ownerKey, repoName),
		{ ref, treePath, depth: HISTORY_WALK_DEPTH },
		opsHooksFor(ownerKey, repoName),
	);
}

/**
 * The commits that changed one file, newest first. A shallow walk that found
 * nothing only means the last change is older than `maxDepth` (say, a README
 * untouched for months), so it escalates once to the full history depth.
 */
export async function getFileHistory(
	ownerKey: string,
	repoName: string,
	ref: string,
	filePath: string,
	limit = 30,
	maxDepth = HISTORY_WALK_DEPTH,
): Promise<FileHistoryResult> {
	const repo = repoFor(ownerKey, repoName);
	const hooks = opsHooksFor(ownerKey, repoName);
	const result = await opsGetFileHistory(
		repo,
		{ ref, filePath, limit, maxDepth },
		hooks,
	);
	if (
		result.entries.length > 0 ||
		!result.truncated ||
		maxDepth >= HISTORY_WALK_DEPTH
	) {
		return result;
	}
	return opsGetFileHistory(
		repo,
		{ ref, filePath, limit, maxDepth: HISTORY_WALK_DEPTH },
		hooks,
	);
}

/** A blame, or the reason this file can't be blamed within the work budget. */
export type BlameView =
	| ({ kind: "blame" } & BlameResult)
	| { kind: "too-large"; metric: "bytes" | "lines"; limit: number }
	| { kind: "binary" };

export async function getBlame(
	ownerKey: string,
	repoName: string,
	ref: string,
	filePath: string,
): Promise<BlameView> {
	try {
		const blame = await opsGetBlame(
			repoFor(ownerKey, repoName),
			{ ref, filePath },
			opsHooksFor(ownerKey, repoName),
		);
		return { kind: "blame", ...blame };
	} catch (err) {
		if (err instanceof BlameLimitError) {
			return err.metric === "binary"
				? { kind: "binary" }
				: { kind: "too-large", metric: err.metric, limit: err.limit };
		}
		throw err;
	}
}

export function getCommitDiff(
	ownerKey: string,
	repoName: string,
	commitSha: string,
): Promise<DiffResult> {
	return opsGetCommitDiff(
		repoFor(ownerKey, repoName),
		commitSha,
		{},
		opsHooksFor(ownerKey, repoName),
	);
}

export function getBranchDiff(
	ownerKey: string,
	repoName: string,
	baseRef: string,
	compareRef: string,
): Promise<DiffResult> {
	return getDiffBetweenRefs(
		repoFor(ownerKey, repoName),
		baseRef,
		compareRef,
		{},
		opsHooksFor(ownerKey, repoName),
	);
}

/** Two-dot `base..head`: the two commits' trees compared directly. */
export function getDirectDiff(
	ownerKey: string,
	repoName: string,
	baseRef: string,
	compareRef: string,
): Promise<DiffResult> {
	return getDirectDiffBetweenRefs(
		repoFor(ownerKey, repoName),
		baseRef,
		compareRef,
		{},
		opsHooksFor(ownerKey, repoName),
	);
}

export function getMergeBase(
	ownerKey: string,
	repoName: string,
	refA: string,
	refB: string,
): Promise<string | undefined> {
	return getMergeBaseOid(repoFor(ownerKey, repoName), refA, refB);
}

/** The commits `head` has that `base` doesn't, oldest first (as GitHub lists them). */
export type CommitsBetween = {
	commits: CommitSummary[];
	/** More commits exist than `limit`; the newest are left out. */
	truncated: boolean;
	/**
	 * The bounded walk ended before reaching base's history on every path,
	 * so the list may include commits that are on base.
	 */
	incomplete: boolean;
};

/**
 * `log base..head`, composed from two memoized bounded walks. Follow head's
 * parents until reaching base's history, rather than subtracting shallow logs:
 * their different cutoffs would otherwise count old shared commits as new.
 * `base` and `head` may be branch names or commit shas.
 */
export async function getCommitsBetween(
	ownerKey: string,
	repoName: string,
	base: string,
	head: string,
	limit: number,
): Promise<CommitsBetween> {
	const { commits, ...rest } = await getCommitInfosBetween(
		ownerKey,
		repoName,
		base,
		head,
		limit,
	);
	return { commits: commits.map(summarizeCommit), ...rest };
}

/** `getCommitsBetween` with the full parsed commits (for patches). */
export async function getCommitInfosBetween(
	ownerKey: string,
	repoName: string,
	base: string,
	head: string,
	limit: number,
): Promise<Omit<CommitsBetween, "commits"> & { commits: CommitInfo[] }> {
	const [baseLog, headLog] = await Promise.all([
		getCommitLog(ownerKey, repoName, base, HISTORY_WALK_DEPTH),
		getCommitLog(ownerKey, repoName, head, HISTORY_WALK_DEPTH),
	]);
	const onBase = new Set(baseLog.map((commit) => commit.oid));
	const byOid = new Map(headLog.map((commit) => [commit.oid, commit]));
	const exclusive = new Set<string>();
	const pending = headLog.length ? [headLog[0].oid] : [];
	let incomplete = false;
	while (pending.length) {
		const oid = pending.pop();
		if (!oid || onBase.has(oid) || exclusive.has(oid)) continue;
		const info = byOid.get(oid);
		if (!info) {
			incomplete = true;
			continue;
		}
		exclusive.add(oid);
		pending.push(...info.commit.parent);
	}
	const oldestFirst = headLog
		.filter((commit) => exclusive.has(commit.oid))
		.reverse();
	return {
		commits: oldestFirst.slice(0, limit),
		truncated: oldestFirst.length > limit,
		incomplete,
	};
}

/**
 * GitHub's `rebaseable`: whether `head` would rebase onto `base` without a
 * conflict. A dry run that writes nothing; `null` when the histories can't be
 * rebased at all (unrelated histories). A missing ref throws, as a rebase
 * would: the caller decides what a gone branch means.
 */
export async function getRebaseable(
	ownerKey: string,
	repoName: string,
	head: string,
	base: string,
): Promise<boolean | null> {
	try {
		return await rebaseable(repoFor(ownerKey, repoName), head, base);
	} catch (error) {
		if (error instanceof GitEdgeError) return null;
		throw error;
	}
}

/**
 * The entry at `filePath` in `ref` (`undefined` when absent); the root (`""`)
 * is the commit's tree. Used by the REST contents endpoint.
 */
export async function getPathEntry(
	ownerKey: string,
	repoName: string,
	ref: string,
	filePath: string,
): Promise<{ entry: TreeEntry | undefined; commitOid: string }> {
	const repo = repoFor(ownerKey, repoName);
	const hooks = opsHooksFor(ownerKey, repoName);
	if (filePath === "") {
		const { oid, commit } = await resolveCommit(repo, ref);
		return {
			commitOid: oid,
			entry: { path: "", mode: "040000", type: "tree", oid: commit.tree },
		};
	}
	return findFileEntry(repo, ref, filePath, hooks);
}

export function getBlobByOid(
	ownerKey: string,
	repoName: string,
	oid: string,
): Promise<Uint8Array> {
	return getBlob(repoFor(ownerKey, repoName), oid);
}

export async function getBlobSize(
	ownerKey: string,
	repoName: string,
	oid: string,
): Promise<number> {
	const repo = repoFor(ownerKey, repoName);
	const known = await getObjectSize(repo, oid);
	return known ?? (await getBlob(repo, oid)).byteLength;
}

/**
 * Many blobs' sizes in few range reads (the library batches entries that sit
 * near each other in a pack). A size the pack can't answer (a loose object, a
 * store without range reads) is read, at most `concurrency` at a time.
 */
export async function getBlobSizes(
	ownerKey: string,
	repoName: string,
	oids: readonly string[],
	concurrency = 8,
): Promise<Map<string, number>> {
	const repo = repoFor(ownerKey, repoName);
	const known = await getObjectSizes(repo, oids);
	const sizes = new Map<string, number>();
	const unknown: string[] = [];
	for (const [oid, size] of known) {
		if (size === null) unknown.push(oid);
		else sizes.set(oid, size);
	}
	for (let at = 0; at < unknown.length; at += concurrency) {
		await Promise.all(
			unknown.slice(at, at + concurrency).map(async (oid) => {
				sizes.set(oid, (await getBlob(repo, oid)).byteLength);
			}),
		);
	}
	return sizes;
}

export async function getSubmoduleUrls(
	ownerKey: string,
	repoName: string,
	commitOid: string,
): Promise<Map<string, string>> {
	const modules = await getSubmodules(repoFor(ownerKey, repoName), commitOid);
	return new Map(modules.map((module) => [module.path, module.url]));
}

export interface TreeListing {
	sha: string;
	entries: TreeEntry[];
	truncated: boolean;
}

/**
 * A tree by oid (a commit oid names its tree), optionally flattened with full
 * paths. At most `limit` entries; `truncated` says more exist.
 */
export async function getTreeByOid(
	ownerKey: string,
	repoName: string,
	oid: string,
	{ recursive = false, limit = 10_000 } = {},
): Promise<TreeListing> {
	const repo = repoFor(ownerKey, repoName);
	const read = async (treeOid: string) => {
		try {
			return await git.readTree({ ...repo, oid: treeOid });
		} catch (error) {
			const code = (error as { code?: string })?.code;
			if (
				isNotFoundError(error) ||
				code === "ObjectTypeError" ||
				code === "NotFoundError"
			) {
				throw new GitObjectNotFoundError(`Tree ${treeOid} not found`);
			}
			throw error;
		}
	};
	const root = await read(oid);
	const entries: TreeEntry[] = [];
	let truncated = false;
	const queue = [{ prefix: "", tree: root.tree }];
	for (let next = queue.shift(); next && !truncated; next = queue.shift()) {
		for (const item of next.tree) {
			if (entries.length >= limit) {
				truncated = true;
				break;
			}
			const path = next.prefix ? `${next.prefix}/${item.path}` : item.path;
			entries.push({ path, mode: item.mode, type: item.type, oid: item.oid });
			if (recursive && item.type === "tree") {
				queue.push({ prefix: path, tree: (await read(item.oid)).tree });
			}
		}
	}
	if (recursive) {
		entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
	}
	return { sha: root.oid, entries, truncated };
}

/** A ref and the object it points at, unpeeled (an annotated tag is its tag object). */
export interface RefTarget {
	ref: string;
	sha: string;
	type: "commit" | "tag";
}

export async function getAllRefs(
	ownerKey: string,
	repoName: string,
): Promise<RefTarget[]> {
	const repo = repoFor(ownerKey, repoName);
	const [branches, tags] = await Promise.all([
		listBranches(repo),
		listTags(repo),
	]);
	const refs: RefTarget[] = [
		...branches.map((branch) => ({
			ref: `refs/heads/${branch.name}`,
			sha: branch.commit,
			type: "commit" as const,
		})),
		...tags.map((tag) => ({
			ref: `refs/tags/${tag.name}`,
			sha: tag.tagObject ?? tag.commit,
			type: tag.tagObject ? ("tag" as const) : ("commit" as const),
		})),
	];
	return refs.sort((a, b) => (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0));
}

/** The annotated tag object `oid`, or null when `oid` isn't a tag (NotFoundError when absent). */
export async function getTagObject(
	ownerKey: string,
	repoName: string,
	oid: string,
) {
	const { type, object } = await git.readObject({
		...repoFor(ownerKey, repoName),
		oid,
		format: "parsed",
	});
	if (type !== "tag") return null;
	return object as {
		object: string;
		type: "commit" | "tree" | "blob" | "tag";
		tag: string;
		tagger: {
			name: string;
			email: string;
			timestamp: number;
			timezoneOffset: number;
		};
		message: string;
	};
}

/**
 * The raw content and type of one Git object. Signature verification needs
 * the object's exact bytes: the signed payload is the content with the
 * signature header removed, which the parsed commit/tag does not preserve.
 */
export async function getRawObject(
	ownerKey: string,
	repoName: string,
	oid: string,
): Promise<{ type: string; content: string }> {
	const { type, object } = await git.readObject({
		...repoFor(ownerKey, repoName),
		oid,
		format: "content",
	});
	return { type, content: Buffer.from(object as Uint8Array).toString("utf8") };
}
