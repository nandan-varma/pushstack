/** Disk-backed object storage for local development and tests. Node-only. */
import {
	copyFile,
	mkdir,
	mkdtemp,
	open,
	readdir,
	readFile,
	rename,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import type {
	ListOptions,
	ListResult,
	ObjectStat,
	ObjectStore,
} from "../types.js";

function absent(error: NodeJS.ErrnoException): null {
	if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
	throw error;
}

export class FileObjectStore implements ObjectStore {
	private readonly staging = new Set<string>();

	constructor(private readonly root: string) {}

	private fileFor(key: string): string {
		const file = path.resolve(this.root, key);
		if (!file.startsWith(path.resolve(this.root) + path.sep)) {
			throw new Error(`Storage key escapes the store root: ${key}`);
		}
		return file;
	}

	private async replace<T>(
		key: string,
		write: (file: string) => Promise<T>,
	): Promise<T> {
		const file = this.fileFor(key);
		await mkdir(path.dirname(file), { recursive: true });
		const dir = await mkdtemp(path.join(path.dirname(file), ".git-fs-"));
		this.staging.add(dir);
		const temp = path.join(dir, "object");
		try {
			const result = await write(temp);
			await rename(temp, file);
			return result;
		} finally {
			await rm(dir, { recursive: true, force: true });
			this.staging.delete(dir);
		}
	}

	async get(key: string): Promise<Uint8Array | null> {
		if (!(await this.head(key))) return null;
		const bytes = await readFile(this.fileFor(key)).catch(absent);
		return bytes
			? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.length)
			: null;
	}

	async getRange(
		key: string,
		start: number,
		end: number,
	): Promise<Uint8Array | null> {
		const body = await this.getStream(key, { start, end });
		return body ? new Uint8Array(await new Response(body).arrayBuffer()) : null;
	}

	async getStream(
		key: string,
		range?: { start: number; end: number },
	): Promise<ReadableStream<Uint8Array> | null> {
		const handle = await open(this.fileFor(key), "r").catch(absent);
		if (!handle) return null;
		try {
			const info = await handle.stat();
			if (!info.isFile()) {
				await handle.close();
				return null;
			}
			const start = range?.start ?? 0;
			const end = Math.min(range?.end ?? info.size - 1, info.size - 1);
			if (end < start) {
				await handle.close();
				return new ReadableStream({
					start: (controller) => controller.close(),
				});
			}
			return Readable.toWeb(handle.createReadStream({ start, end }), {
				strategy: {
					highWaterMark: 64 * 1024,
					size: (chunk: Uint8Array) => chunk.byteLength,
				},
			}) as ReadableStream<Uint8Array>;
		} catch (error) {
			await handle.close();
			throw error;
		}
	}

	async head(key: string): Promise<ObjectStat | null> {
		const info = await stat(this.fileFor(key)).catch(absent);
		return info?.isFile() ? { size: info.size } : null;
	}

	async list(prefix: string, options?: ListOptions): Promise<ListResult> {
		const objects: ListResult["objects"] = [];
		const prefixes = new Set<string>();
		const limit = options?.limit ?? Number.POSITIVE_INFINITY;
		const visit = async (dir: string, parent: string): Promise<void> => {
			const entries = await readdir(dir, { withFileTypes: true }).catch(absent);
			for (const entry of entries ?? []) {
				const key = parent + entry.name;
				const full = path.join(dir, entry.name);
				if (this.staging.has(full)) continue;
				if (entry.isDirectory()) {
					const child = `${key}/`;
					if (child.startsWith(prefix) || prefix.startsWith(child)) {
						await visit(full, child);
					}
				} else if (entry.isFile() && key.startsWith(prefix)) {
					const delimiter = options?.delimiter;
					const at = delimiter ? key.indexOf(delimiter, prefix.length) : -1;
					if (delimiter && at >= 0) {
						prefixes.add(key.slice(0, at + delimiter.length));
					} else {
						const info = await stat(full).catch(absent);
						if (info) objects.push({ key, size: info.size });
					}
				}
				if (objects.length + prefixes.size >= limit) break;
			}
		};
		await visit(path.resolve(this.root), "");
		return { objects, prefixes: [...prefixes] };
	}

	async put(key: string, data: Uint8Array): Promise<void> {
		await this.replace(key, (file) => writeFile(file, data));
	}

	async putStream(
		key: string,
		body: ReadableStream<Uint8Array>,
	): Promise<{ size: number }> {
		return this.replace(key, async (file) => {
			const handle = await open(file, "wx");
			try {
				let size = 0;
				const reader = body.getReader();
				try {
					for (;;) {
						const { done, value } = await reader.read();
						if (done) return { size };
						for (let offset = 0; offset < value.length; ) {
							const { bytesWritten } = await handle.write(
								value,
								offset,
								value.length - offset,
							);
							if (bytesWritten === 0)
								throw new Error("Failed to write streamed object");
							size += bytesWritten;
							offset += bytesWritten;
						}
					}
				} catch (error) {
					void reader.cancel(error).catch(() => {});
					throw error;
				} finally {
					reader.releaseLock();
				}
			} finally {
				await handle.close();
			}
		});
	}

	async copy(from: string, to: string): Promise<void> {
		await this.replace(to, (file) => copyFile(this.fileFor(from), file));
	}

	async delete(key: string): Promise<void> {
		const file = this.fileFor(key);
		if (await this.head(key)) await rm(file, { force: true });
	}
}
