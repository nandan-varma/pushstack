/**
 * Explicit RefStore boundary and a git-fs client that routes refs/HEAD to it
 * while immutable objects and packs stay on the object store.
 */
import { enoent, enotdir, enotempty } from "./errors.js";
import type { GitFs } from "./git-fs.js";
import { normalizePath } from "./path.js";
import type { ObjectStat, Stat } from "./types.js";

export interface RefHead {
	/** Symbolic target (e.g. refs/heads/main), or null when detached. */
	ref: string | null;
	/** Resolved commit oid when available, or null for an unborn HEAD. */
	oid: string | null;
}

export interface RefSnapshot {
	initialized: boolean;
	generation: number;
	head: RefHead;
	refs: Record<string, string>;
	/**
	 * Keys of every indexed pack, from a store that keeps the pack manifest:
	 * read with the refs, so the packs match the commits they point at.
	 */
	packs?: string[];
}

export interface PublishLease {
	token: string;
	snapshotGeneration: number;
	expiresAt: number;
}

export interface PublishUpdate {
	refName: string;
	oldOid: string;
	newOid: string;
}

export interface PublishResultEntry {
	refName: string;
	ok: boolean;
	reason?: string;
}

export interface CommitPublishInput {
	token: string;
	snapshotGeneration: number;
	updates: readonly PublishUpdate[];
	pack?: {
		sha?: string;
		key: string;
		size: number;
		objectCount: number;
	};
}

export interface CommitPublishResult {
	ok: boolean;
	reason?: string;
	results: PublishResultEntry[];
	generation?: number;
}

export interface RecordPackInput {
	sha: string;
	key: string;
	size?: number;
	objectCount?: number;
}

export interface RefStore {
	snapshot(): Promise<RefSnapshot>;
	init(defaultBranch: string): Promise<void>;
	getRef(name: string): Promise<string | null>;
	listRefs(prefix: string): Promise<Array<{ name: string; oid: string }>>;
	setRef(name: string, oid: string): Promise<void>;
	deleteRef(name: string): Promise<void>;
	setHead(head: { ref?: string | null; oid?: string | null }): Promise<void>;
	beginPublish(): Promise<PublishLease>;
	commitPublish(input: CommitPublishInput): Promise<CommitPublishResult>;
	abortPublish(token: string): Promise<void>;
	recordPack?(pack: RecordPackInput): Promise<void>;
	deletePack?(key: string): Promise<void>;
	/** The manifest's pack keys now, for a listing newer than the snapshot. */
	packKeys?(): Promise<string[]>;
	deleteAll?(): Promise<void>;
}

/**
 * `refStore` read from one snapshot, fetched on first use: every ref read is
 * then local, however many isomorphic-git makes (it reads refs one file at a
 * time, so listing branches is a read per branch). Its own ref writes drop the
 * snapshot so it reads them back, and taking a publish lease does too, so a
 * push compares against refs read under the fence. Writes made elsewhere show
 * up only in a new wrapper: make one per unit of work, such as a request.
 */
export function snapshotRefStore(refStore: RefStore): RefStore {
	const { deleteAll } = refStore;
	let current: Promise<RefSnapshot> | null = null;
	const snapshot = (): Promise<RefSnapshot> => {
		if (!current) {
			const pending = refStore.snapshot();
			current = pending;
			pending.catch(() => {
				if (current === pending) current = null;
			});
		}
		return current;
	};
	const writing = async <T>(write: () => Promise<T>): Promise<T> => {
		current = null;
		try {
			return await write();
		} finally {
			current = null;
		}
	};
	return {
		snapshot,
		getRef: async (name) => (await snapshot()).refs[name] ?? null,
		listRefs: async (prefix) =>
			Object.entries((await snapshot()).refs)
				.filter(([name]) => name.startsWith(prefix))
				.map(([name, oid]) => ({ name, oid })),
		init: (defaultBranch) => writing(() => refStore.init(defaultBranch)),
		setRef: (name, oid) => writing(() => refStore.setRef(name, oid)),
		deleteRef: (name) => writing(() => refStore.deleteRef(name)),
		setHead: (head) => writing(() => refStore.setHead(head)),
		beginPublish: () => writing(() => refStore.beginPublish()),
		commitPublish: (input) => writing(() => refStore.commitPublish(input)),
		abortPublish: (token) => refStore.abortPublish(token),
		recordPack: refStore.recordPack?.bind(refStore),
		deletePack: refStore.deletePack?.bind(refStore),
		packKeys: refStore.packKeys?.bind(refStore),
		deleteAll: deleteAll && (() => writing(() => deleteAll.call(refStore))),
	};
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function asText(data: Uint8Array | string): string {
	return typeof data === "string" ? data : textDecoder.decode(data);
}

function fileStat(size: number): Stat {
	return {
		type: "file",
		mode: 0o100644,
		size,
		ino: 0,
		mtimeMs: 0,
		ctimeMs: 0,
		uid: 0,
		gid: 0,
		dev: 0,
		mtime: new Date(0),
		ctime: new Date(0),
		isFile: () => true,
		isDirectory: () => false,
		isSymbolicLink: () => false,
	};
}

function dirStat(): Stat {
	return {
		type: "dir",
		mode: 0o40000,
		size: 0,
		ino: 0,
		mtimeMs: 0,
		ctimeMs: 0,
		uid: 0,
		gid: 0,
		dev: 0,
		mtime: new Date(0),
		ctime: new Date(0),
		isFile: () => false,
		isDirectory: () => true,
		isSymbolicLink: () => false,
	};
}

const PACK_FILE_RE = /^objects\/pack\/pack-([0-9a-f]{40})\.(pack|idx)$/;

/** The pack checksum of a gitdir-relative `.pack` or `.idx` path. */
function packSha(relative: string, ext: "pack" | "idx"): string | undefined {
	const match = PACK_FILE_RE.exec(relative);
	return match?.[2] === ext ? match[1] : undefined;
}

/** An idx v2's object count: the last fanout entry. */
function idxObjectCount(idx: Uint8Array): number {
	if (idx.byteLength < 1032) return 0;
	return new DataView(idx.buffer, idx.byteOffset + 1028, 4).getUint32(0, false);
}

const DEFAULT_CONFIG = "[core]\n\trepositoryformatversion = 0\n\tbare = true\n";

/**
 * Wrap an object-store GitFs with a per-repository RefStore. Only HEAD, refs
 * and the virtual bare-repo config/description are handled here; object and
 * pack bytes continue through the R2 binding store. Pack writes/deletes are
 * mirrored into the DO pack manifest when the RefStore supports it.
 */
export function createRefGitFs(
	base: GitFs,
	gitdirInput: string,
	refStore: RefStore,
): GitFs {
	const gitdir = normalizePath(gitdirInput);

	const gitdirRelative = (filepath: string): string | null => {
		const path = normalizePath(filepath);
		if (path === gitdir) return "";
		return path.startsWith(`${gitdir}/`) ? path.slice(gitdir.length + 1) : null;
	};

	const listRefsRelative = async (prefix: string): Promise<string[]> => {
		const refs = await refStore.listRefs(prefix);
		return refs
			.filter((ref) => ref.name.startsWith(prefix))
			.map((ref) => ref.name.slice(prefix.length));
	};

	async function refDirectoryNames(relative: string): Promise<string[]> {
		const refs = await refStore.listRefs(`${relative}/`);
		const names = new Set<string>();
		for (const { name } of refs) {
			const rest = name.slice(relative.length + 1);
			const slash = rest.indexOf("/");
			names.add(slash === -1 ? rest : rest.slice(0, slash));
		}
		return [...names].sort();
	}

	async function isRefDirectory(relative: string): Promise<boolean> {
		if (relative === "refs") return true;
		if (relative.startsWith("refs/")) {
			const refs = await refStore.listRefs(`${relative}/`);
			return refs.length > 0;
		}
		return false;
	}

	async function headContent(): Promise<string | null> {
		const snapshot = await refStore.snapshot();
		if (!snapshot.initialized) return null;
		if (snapshot.head.ref) return `ref: ${snapshot.head.ref}\n`;
		return snapshot.head.oid ? `${snapshot.head.oid}\n` : "";
	}

	async function statPath(path: string): Promise<Stat> {
		const relative = gitdirRelative(path);
		if (relative === null) return base.promises.stat(path);
		if (relative === "") return dirStat();
		if (relative === "HEAD") {
			const content = await headContent();
			if (content === null) throw enoent("stat", path);
			return fileStat(textEncoder.encode(content).length);
		}
		if (relative === "config" || relative === "description") {
			return fileStat(
				textEncoder.encode(relative === "config" ? DEFAULT_CONFIG : "").length,
			);
		}
		if (relative === "packed-refs" || relative === "shallow") {
			throw enoent("stat", path);
		}
		if (relative === "refs" || relative.startsWith("refs/")) {
			const oid = await refStore.getRef(relative);
			if (oid !== null) return fileStat(oid.length + 1);
			if (await isRefDirectory(relative)) return dirStat();
			throw enoent("stat", path);
		}
		return base.promises.stat(path);
	}

	async function readFile(
		filepath: string,
		opts?: Parameters<GitFs["promises"]["readFile"]>[1],
	) {
		const relative = gitdirRelative(filepath);
		const encoding = typeof opts === "string" ? opts : opts?.encoding;
		if (relative === "HEAD") {
			const content = await headContent();
			if (content === null) throw enoent("open", filepath);
			return encoding === "utf8" ? content : textEncoder.encode(content);
		}
		if (relative === "config" || relative === "description") {
			const content = relative === "config" ? DEFAULT_CONFIG : "";
			return encoding === "utf8" ? content : textEncoder.encode(content);
		}
		if (relative === "packed-refs" || relative === "shallow") {
			throw enoent("open", filepath);
		}
		if (relative?.startsWith("refs/")) {
			const oid = await refStore.getRef(relative);
			if (oid === null) throw enoent("open", filepath);
			const content = `${oid}\n`;
			return encoding === "utf8" ? content : textEncoder.encode(content);
		}
		return base.promises.readFile(filepath, opts);
	}

	async function writeFile(
		filepath: string,
		data: Uint8Array | string,
		opts?: Parameters<GitFs["promises"]["writeFile"]>[2],
	) {
		const relative = gitdirRelative(filepath);
		if (relative === "HEAD") {
			const text = asText(data).trim();
			if (text.startsWith("ref: ")) {
				await refStore.setHead({ ref: text.slice(5).trim(), oid: null });
			} else {
				await refStore.setHead({ ref: null, oid: text });
			}
			return;
		}
		if (relative === "config" || relative === "description") return;
		if (relative?.startsWith("refs/")) {
			const oid = asText(data).trim();
			await refStore.setRef(relative, oid);
			return;
		}
		await base.promises.writeFile(filepath, data, opts);
		const sha = relative === null ? undefined : packSha(relative, "idx");
		if (sha && refStore.recordPack) {
			// Like git, a pack exists for readers once its index does: the pack
			// is always stored first, so the manifest gains it here, whole.
			const bytes = typeof data === "string" ? textEncoder.encode(data) : data;
			const packKey = `${gitdir}/objects/pack/pack-${sha}.pack`;
			const { size } = await base.promises.stat(packKey);
			await refStore.recordPack({
				sha,
				key: packKey,
				size,
				objectCount: idxObjectCount(bytes),
			});
		}
	}

	async function unlink(filepath: string) {
		const relative = gitdirRelative(filepath);
		if (relative === "HEAD") {
			throw enoent("unlink", filepath);
		}
		if (relative === "config" || relative === "description") return;
		if (relative?.startsWith("refs/")) {
			const oid = await refStore.getRef(relative);
			if (oid === null) throw enoent("unlink", filepath);
			await refStore.deleteRef(relative);
			return;
		}
		const exists = await base.promises.stat(filepath).catch(() => null);
		if (!exists) throw enoent("unlink", filepath);
		await base.promises.unlink(filepath);
		// Without either file the pack is gone for readers.
		const sha =
			relative === null
				? undefined
				: (packSha(relative, "idx") ?? packSha(relative, "pack"));
		if (sha && refStore.deletePack) {
			await refStore.deletePack(`${gitdir}/objects/pack/pack-${sha}.pack`);
		}
	}

	async function readdir(dirpath: string): Promise<string[]> {
		const relative = gitdirRelative(dirpath);
		if (relative === null) return base.promises.readdir(dirpath);
		if (relative === "") {
			const snapshot = await refStore.snapshot();
			const names = new Set<string>();
			if (snapshot.initialized) {
				names.add("HEAD");
				names.add("config");
			}
			if (Object.keys(snapshot.refs).length > 0) names.add("refs");
			const objectNames = await base.promises
				.readdir(`${gitdir}/objects`)
				.catch(() => [] as string[]);
			if (objectNames.length > 0) names.add("objects");
			if (names.size === 0) throw enoent("scandir", dirpath);
			return [...names].sort();
		}
		if (relative === "refs" || relative.startsWith("refs/")) {
			const names = await refDirectoryNames(relative);
			if (names.length === 0) {
				const oid = await refStore.getRef(relative);
				if (oid !== null) throw enotdir("scandir", dirpath);
				throw enoent("scandir", dirpath);
			}
			return names;
		}
		if (relative === "HEAD" || relative === "config") {
			throw enotdir("scandir", dirpath);
		}
		return base.promises.readdir(dirpath);
	}

	async function stat(filepath: string): Promise<Stat> {
		const relative = gitdirRelative(filepath);
		if (relative === null) return base.promises.stat(filepath);
		return statPath(filepath);
	}

	async function lstat(filepath: string): Promise<Stat> {
		const relative = gitdirRelative(filepath);
		if (relative === null) return base.promises.lstat(filepath);
		return statPath(filepath);
	}

	async function listFilesRecursively(dirpath: string): Promise<string[]> {
		const relative = gitdirRelative(dirpath);
		if (relative === null) return base.listFilesRecursively(dirpath);
		if (relative === "refs" || relative.startsWith("refs/")) {
			return listRefsRelative(`${relative}/`);
		}
		return base.listFilesRecursively(dirpath);
	}

	const promises: GitFs["promises"] = {
		...base.promises,
		readFile,
		writeFile,
		unlink,
		readdir,
		stat,
		lstat,
		mkdir: async (dirpath, opts) => {
			if (gitdirRelative(dirpath) !== null) return;
			await base.promises.mkdir(dirpath, opts);
		},
		rmdir: async (dirpath) => {
			const relative = gitdirRelative(dirpath);
			if (relative !== null) {
				if (relative === "refs" || relative.startsWith("refs/")) {
					const children =
						relative === "refs"
							? Object.keys((await refStore.snapshot()).refs)
							: await refStore.listRefs(`${relative}/`);
					if (children.length > 0) throw enotempty("rmdir", dirpath);
					return;
				}
				return;
			}
			await base.promises.rmdir(dirpath);
		},
	};

	return {
		promises,
		listFilesRecursively,
		detectLooseObjects: (dir) => base.detectLooseObjects(dir),
		prefetchPacks: (dir, options) => base.prefetchPacks(dir, options),
		invalidate: (prefix) => base.invalidate(prefix),
		registerGitdir: (dir, facts) => base.registerGitdir(dir, facts),
	};
}

/** Strip a pack key to the base pack manifest key helpers used by adapters. */
export function refSnapshotToObjectStat(
	snapshot: RefSnapshot,
): ObjectStat | null {
	return snapshot.initialized ? { size: 0 } : null;
}
