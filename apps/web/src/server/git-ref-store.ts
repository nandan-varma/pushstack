/**
 * Worker-side client for the per-repository RepoStore Durable Object export.
 * One DO id holds both repo and wiki refs; gists get their own DO keyed by id.
 */
import { exports } from "cloudflare:workers";
import type {
	CommitPublishInput,
	CommitPublishResult,
	PublishLease,
	RecordPackInput,
	RefSnapshot,
	RefStore,
} from "git-fs-s3";
import {
	getGistGitStoragePrefix,
	getRepoGitStoragePrefix,
	type RepoKind,
} from "./git-storage-naming";
import { perfStep } from "./perf-log";

export interface RepoStoreStub {
	init(kind: string, defaultBranch: string): Promise<void>;
	snapshot(kind: string): Promise<RefSnapshot>;
	getRef(kind: string, name: string): Promise<string | null>;
	listRefs(
		kind: string,
		prefix: string,
	): Promise<Array<{ name: string; oid: string }>>;
	setRef(kind: string, name: string, oid: string): Promise<void>;
	deleteRef(kind: string, name: string): Promise<boolean>;
	setHead(
		kind: string,
		head: { ref?: string | null; oid?: string | null },
	): Promise<void>;
	beginPublish(kind: string): Promise<PublishLease>;
	commitPublish(
		kind: string,
		input: CommitPublishInput,
	): Promise<CommitPublishResult>;
	abortPublish(kind: string, token: string): Promise<void>;
	recordPack(kind: string, pack: RecordPackInput): Promise<void>;
	deletePack(kind: string, key: string): Promise<void>;
	packKeys(kind: string): Promise<string[]>;
	listPacks(kind: string): Promise<
		Array<{
			sha: string;
			key: string;
			size: number;
			objectCount: number;
			state: string;
		}>
	>;
	deleteAll(): Promise<void>;
}

function namespace(): { getByName(name: string): RepoStoreStub } {
	const namespace = (
		exports as unknown as {
			RepoStore?: { getByName(name: string): RepoStoreStub };
		}
	).RepoStore;
	if (!namespace) {
		throw new Error(
			"RepoStore export is not configured (cloudflare.config.ts exports.RepoStore)",
		);
	}
	return namespace;
}

/** Each RPC to the Durable Object as a perf step: they are round trips to another location. */
function timedStub(stub: RepoStoreStub): RepoStoreStub {
	return new Proxy(stub, {
		get(target, property, receiver) {
			const value = Reflect.get(target, property, receiver);
			// `then` must stay absent, or awaiting the stub would call it.
			if (
				typeof value !== "function" ||
				typeof property !== "string" ||
				property === "then"
			) {
				return value;
			}
			// `Reflect.apply`, not `value.apply`: on an RPC stub every property,
			// `apply` included, is a remote method name.
			return (...args: unknown[]) =>
				perfStep(
					`RepoStore ${property}`,
					() => Reflect.apply(value, target, args) as Promise<unknown>,
				);
		},
	});
}

export function repoStoreStub(
	ownerKey: string,
	repoName: string,
): RepoStoreStub {
	return timedStub(namespace().getByName(`repo:${ownerKey}/${repoName}`));
}

export function gistStoreStub(id: string): RepoStoreStub {
	return timedStub(namespace().getByName(`gist:${id}`));
}

function refStoreForKinds(
	stub: RepoStoreStub,
	kind: RepoKind | "gist",
): RefStore {
	return {
		snapshot: () => stub.snapshot(kind),
		init: (defaultBranch) => stub.init(kind, defaultBranch),
		getRef: (name) => stub.getRef(kind, name),
		listRefs: (prefix) => stub.listRefs(kind, prefix),
		setRef: (name, oid) => stub.setRef(kind, name, oid),
		deleteRef: async (name) => {
			await stub.deleteRef(kind, name);
		},
		setHead: (head) => stub.setHead(kind, head),
		beginPublish: () => stub.beginPublish(kind),
		commitPublish: (input) => stub.commitPublish(kind, input),
		abortPublish: (token) => stub.abortPublish(kind, token),
		recordPack: (pack) => stub.recordPack(kind, pack),
		deletePack: (key) => stub.deletePack(kind, key),
		packKeys: () => stub.packKeys(kind),
		deleteAll: () => stub.deleteAll(),
	};
}

export function repoRefStore(
	ownerKey: string,
	repoName: string,
	kind: RepoKind = "repo",
): RefStore {
	return refStoreForKinds(repoStoreStub(ownerKey, repoName), kind);
}

export function gistRefStore(id: string): RefStore {
	return refStoreForKinds(gistStoreStub(id), "gist");
}

async function copyKind(
	from: RepoStoreStub,
	to: RepoStoreStub,
	fromKind: string,
	toKind: string,
	oldPrefix: string,
	newPrefix: string,
	defaultBranch: string,
	overrideHead?: { ref?: string | null; oid?: string | null },
): Promise<void> {
	const snapshot = await from.snapshot(fromKind);
	if (!snapshot.initialized) return;
	await to.init(toKind, defaultBranch);
	for (const [name, oid] of Object.entries(snapshot.refs)) {
		await to.setRef(toKind, name, oid);
	}
	const head = overrideHead ?? snapshot.head;
	if (head.ref) await to.setHead(toKind, { ref: head.ref });
	else await to.setHead(toKind, { oid: head.oid });
	for (const pack of await from.listPacks(fromKind)) {
		if (pack.state !== "committed") continue;
		const key = pack.key.startsWith(oldPrefix)
			? `${newPrefix}${pack.key.slice(oldPrefix.length)}`
			: pack.key;
		await to.recordPack(toKind, {
			sha: pack.sha,
			key,
			size: pack.size,
			objectCount: pack.objectCount,
		});
	}
}

export async function deleteRepoRefState(
	ownerKey: string,
	repoName: string,
): Promise<void> {
	await repoStoreStub(ownerKey, repoName).deleteAll();
}

export async function deleteGistRefState(id: string): Promise<void> {
	await gistStoreStub(id).deleteAll();
}

export async function initRepoRefState(
	ownerKey: string,
	repoName: string,
	defaultBranch: string,
	kind: RepoKind = "repo",
): Promise<void> {
	await repoStoreStub(ownerKey, repoName).init(kind, defaultBranch);
}

export async function initGistRefState(
	id: string,
	defaultBranch: string,
): Promise<void> {
	await gistStoreStub(id).init("gist", defaultBranch);
}

export async function forkRepoRefState(
	parent: { ownerKey: string; repoName: string },
	fork: { ownerKey: string; repoName: string },
	defaultBranch: string,
): Promise<void> {
	const from = repoStoreStub(parent.ownerKey, parent.repoName);
	const to = repoStoreStub(fork.ownerKey, fork.repoName);
	await to.deleteAll();
	await copyKind(
		from,
		to,
		"repo",
		"repo",
		getRepoGitStoragePrefix(parent.ownerKey, parent.repoName, "repo"),
		getRepoGitStoragePrefix(fork.ownerKey, fork.repoName, "repo"),
		defaultBranch,
		{ ref: `refs/heads/${defaultBranch}` },
	);
}

export async function moveRepoRefState(
	oldOwner: string,
	oldName: string,
	newOwner: string,
	newName: string,
): Promise<void> {
	const from = repoStoreStub(oldOwner, oldName);
	const to = repoStoreStub(newOwner, newName);
	await to.deleteAll();
	for (const kind of ["repo", "wiki"] as const) {
		const snap = await from.snapshot(kind);
		const branch =
			snap.head.ref?.replace(/^refs\/heads\//, "") ??
			(kind === "wiki" ? "master" : "main");
		await copyKind(
			from,
			to,
			kind,
			kind,
			getRepoGitStoragePrefix(oldOwner, oldName, kind),
			getRepoGitStoragePrefix(newOwner, newName, kind),
			branch,
		);
	}
	await from.deleteAll();
}

export async function transferRepoRefState(
	oldOwner: string,
	oldName: string,
	newOwner: string,
	newName: string,
): Promise<void> {
	await moveRepoRefState(oldOwner, oldName, newOwner, newName);
}

export async function forkGistRefState(
	parentId: string,
	forkId: string,
): Promise<void> {
	const from = gistStoreStub(parentId);
	const to = gistStoreStub(forkId);
	await to.deleteAll();
	await copyKind(
		from,
		to,
		"gist",
		"gist",
		getGistGitStoragePrefix(parentId),
		getGistGitStoragePrefix(forkId),
		"master",
	);
}
