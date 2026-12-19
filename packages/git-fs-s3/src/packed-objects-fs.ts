import { enoent } from "./errors.js";
import { parseLooseObjectPath } from "./git-layout.js";
import { rawFs } from "./http/types.js";
import type { Repo } from "./ops/types.js";
import {
	MAX_OBJECT_BYTES,
	ObjectTooLargeError,
	type PackedObject,
	PackReader,
	PackVanishedError,
	registerPackReader,
} from "./pack-reader.js";
import { normalizePath } from "./path.js";
import type { GitFsClient, Stat } from "./types.js";

const REFRESH_INTERVAL_MS = 2_000;
const BLOCK_BYTES = 65_535;
const ADLER_MODULUS = 65_521;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function adler32(header: Uint8Array, content: Uint8Array): number {
	let a = 1;
	let b = 0;
	for (const bytes of [header, content]) {
		// Reduce periodically to keep the sums within 32 bits.
		for (let start = 0; start < bytes.length; start += 5552) {
			const end = Math.min(bytes.length, start + 5552);
			for (let i = start; i < end; i++) {
				a += bytes[i] as number;
				b += a;
			}
			a %= ADLER_MODULUS;
			b %= ADLER_MODULUS;
		}
	}
	return (b << 16) | a;
}

function deflateStored({
	type,
	content,
}: PackedObject): Uint8Array<ArrayBuffer> {
	const header = encoder.encode(`${type} ${content.length}\0`);
	const size = header.length + content.length;
	const blocks = Math.ceil(size / BLOCK_BYTES);
	const out = new Uint8Array(2 + 5 * blocks + size + 4);
	const view = new DataView(out.buffer);
	out.set([0x78, 0x01]);
	let written = 2;
	for (let offset = 0; offset < size; offset += BLOCK_BYTES) {
		const length = Math.min(BLOCK_BYTES, size - offset);
		out[written] = offset + length === size ? 1 : 0;
		view.setUint16(written + 1, length, true);
		view.setUint16(written + 3, ~length, true);
		written += 5;
		if (offset === 0) out.set(header, written);
		out.set(
			content.subarray(
				Math.max(0, offset - header.length),
				offset + length - header.length,
			),
			written + (offset === 0 ? header.length : 0),
		);
		written += length;
	}
	view.setUint32(written, adler32(header, content));
	return out;
}

const epoch = new Date(0);
const packedStat: Stat = {
	type: "file",
	mode: 0o100644,
	// Existence probes need no pack content or delta header reads.
	size: 0,
	ino: 0,
	mtimeMs: 0,
	ctimeMs: 0,
	uid: 0,
	gid: 0,
	dev: 0,
	mtime: epoch,
	ctime: epoch,
	isFile: () => true,
	isDirectory: () => false,
	isSymbolicLink: () => false,
};

function isEnoent(error: unknown): boolean {
	return (error as { code?: string } | null)?.code === "ENOENT";
}

const packInvalidators = new WeakMap<Repo["fs"], () => void>();

/** A locally published pack must be readable before the miss throttle expires. */
export function invalidatePackedObjects(repo: Repo): void {
	packInvalidators.get(repo.fs)?.();
}

/** Present packed objects as loose files while retaining raw pack access. */
export function createPackedObjectsRepo(
	repo: Repo,
	options?: { maxObjectBytes?: number },
): Repo {
	const raw = rawFs(repo);
	const base = (repo.fs as GitFsClient).promises;
	const maxObjectBytes = options?.maxObjectBytes ?? MAX_OBJECT_BYTES;
	const reader = new PackReader(repo, { maxObjectBytes });
	const gitdir = normalizePath(repo.gitdir);
	const objectsDir = gitdir ? `${gitdir}/objects` : "objects";
	const packDir = `${objectsDir}/pack`;
	let listing: Promise<void> | undefined;
	let listingFailed = false;
	let nextRefresh = 0;
	let invalidated = false;

	function packError(error: unknown): never {
		// An index removed during LIST/GET isn't an absent loose object.
		if (isEnoent(error)) throw new PackVanishedError(packDir);
		throw error;
	}

	function refresh(): Promise<void> {
		invalidated = false;
		listingFailed = false;
		nextRefresh = Date.now() + REFRESH_INTERVAL_MS;
		const pending = reader
			.refresh()
			.then(() => {})
			.catch((error: unknown) => {
				if (listing === pending) listingFailed = true;
				packError(error);
			});
		listing = pending;
		return pending;
	}

	function currentListing(refreshExpired = false): Promise<void> {
		return !listing ||
			invalidated ||
			((refreshExpired || listingFailed) && Date.now() >= nextRefresh)
			? refresh()
			: listing;
	}

	async function lookup<T>(find: () => Promise<T | null>): Promise<T | null> {
		const initial = currentListing();
		let vanished: PackVanishedError | undefined;
		try {
			await initial;
			const found = await find().catch(packError);
			if (found !== null) return found;
		} catch (error) {
			if (!(error instanceof PackVanishedError)) throw error;
			vanished = error;
		}
		const retry = currentListing(true);
		if (retry === initial) {
			if (vanished) throw vanished;
			return null;
		}
		await retry;
		return find().catch(packError);
	}

	function isHiddenPack(path: string): boolean {
		if (!path.startsWith(`${packDir}/`)) return false;
		const name = path.slice(packDir.length + 1);
		return !name.includes("/") && /\.(pack|idx)$/.test(name);
	}

	function looseOid(path: string): string | undefined {
		const loose = parseLooseObjectPath(path);
		return loose?.gitdir === gitdir ? loose.oid : undefined;
	}

	const overrides = {
		async readFile(path, opts) {
			// isomorphic-git probes readFile() with no filename.
			if (typeof path !== "string") return base.readFile(path, opts);
			const normalized = normalizePath(path);
			if (isHiddenPack(normalized)) throw enoent("open", path);
			try {
				return await base.readFile(path, opts);
			} catch (error) {
				const oid = looseOid(normalized);
				if (!oid || !isEnoent(error)) throw error;
				const object = await lookup(() => reader.readObject(oid));
				if (!object) throw enoent("open", path);
				if (object.content.length > maxObjectBytes) {
					throw new ObjectTooLargeError(
						oid,
						object.content.length,
						maxObjectBytes,
					);
				}
				const bytes = deflateStored(object);
				return opts === "utf8" || opts?.encoding === "utf8"
					? decoder.decode(bytes)
					: bytes;
			}
		},
		stat: stat("stat"),
		lstat: stat("lstat"),
		async readdir(path) {
			const normalized = normalizePath(path);
			if (normalized === packDir) return [];
			const prefix = normalized.slice(objectsDir.length + 1);
			if (
				!normalized.startsWith(`${objectsDir}/`) ||
				!/^[0-9a-f]{2}$/.test(prefix)
			) {
				return base.readdir(path);
			}
			// A new pack can add matches even when this bucket was already nonempty.
			await currentListing(true);
			const [names, oids] = await Promise.all([
				base.readdir(path).catch((error: unknown) => {
					if (isEnoent(error)) return [];
					throw error;
				}),
				reader.oidsWithPrefix(prefix).catch(packError),
			]);
			return [
				...new Set([...names, ...oids.map((oid) => oid.slice(2))]),
			].sort();
		},
	} satisfies Pick<
		GitFsClient["promises"],
		"readFile" | "stat" | "lstat" | "readdir"
	>;

	function stat(method: "stat" | "lstat") {
		return async (path: string): Promise<Stat> => {
			const normalized = normalizePath(path);
			if (isHiddenPack(normalized)) throw enoent(method, path);
			try {
				return await base[method](path);
			} catch (error) {
				const oid = looseOid(normalized);
				if (!oid || !isEnoent(error)) throw error;
				await currentListing(true);
				const found = await reader.locate(oid).catch(packError);
				if (!found) throw error;
				return { ...packedStat };
			}
		};
	}

	const promises = new Proxy(base, {
		get(target, property) {
			if (Object.hasOwn(overrides, property)) {
				return overrides[property as keyof typeof overrides];
			}
			const value = Reflect.get(target, property);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	const fs = new Proxy(repo.fs, {
		get(target, property) {
			if (property === "promises") return promises;
			const value = Reflect.get(target, property);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	packInvalidators.set(fs, () => {
		invalidated = true;
		reader.forgetListing();
	});
	registerPackReader(fs, reader);
	return { ...repo, fs, raw };
}
