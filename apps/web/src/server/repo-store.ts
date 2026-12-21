/**
 * One SQLite-backed Durable Object per repository (and per gist): the source
 * of truth for refs/HEAD, pack manifest, repo limits and push publication.
 * The Worker entry re-exports this class; cloudflare.config.ts declares it as
 * exports.RepoStore.
 */
import { DurableObject } from "cloudflare:workers";
import {
	type DurableStorageLike,
	type R2BindingLike,
	RepoStoreCore,
} from "./repo-store-core";

export class RepoStore extends DurableObject {
	private readonly core: RepoStoreCore;

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		this.core = new RepoStoreCore(
			ctx.storage as unknown as DurableStorageLike,
			(env as unknown as { STORAGE?: R2BindingLike }).STORAGE,
		);
	}

	init(kind: string, defaultBranch: string) {
		return this.core.init(kind, defaultBranch);
	}

	snapshot(kind: string) {
		return this.core.snapshot(kind);
	}

	getRef(kind: string, name: string) {
		return this.core.getRef(kind, name);
	}

	listRefs(kind: string, prefix: string) {
		return this.core.listRefs(kind, prefix);
	}

	setRef(kind: string, name: string, oid: string) {
		return this.core.setRef(kind, name, oid);
	}

	deleteRef(kind: string, name: string) {
		return this.core.deleteRef(kind, name);
	}

	setHead(kind: string, head: { ref?: string | null; oid?: string | null }) {
		return this.core.setHead(kind, head);
	}

	beginPublish(kind: string) {
		return this.core.beginPublish(kind);
	}

	commitPublish(
		kind: string,
		input: Parameters<RepoStoreCore["commitPublish"]>[1],
	) {
		return this.core.commitPublish(kind, input);
	}

	abortPublish(kind: string, token: string) {
		return this.core.abortPublish(kind, token);
	}

	recordPack(kind: string, pack: Parameters<RepoStoreCore["recordPack"]>[1]) {
		return this.core.recordPack(kind, pack);
	}

	deletePack(kind: string, key: string) {
		return this.core.deletePack(kind, key);
	}

	packKeys(kind: string) {
		return this.core.packKeys(kind);
	}

	listPacks(kind: string) {
		return this.core.listPacks(kind);
	}

	deleteAll() {
		return this.core.deleteAll();
	}

	alarm() {
		return this.core.alarm();
	}
}
