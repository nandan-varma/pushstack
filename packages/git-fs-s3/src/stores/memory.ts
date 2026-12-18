import type {
	ListOptions,
	ListResult,
	ObjectStat,
	ObjectStore,
} from "../types.js";

/**
 * In-memory {@link ObjectStore}. Useful for tests, examples, and ephemeral
 * repositories; also the reference implementation for the list/delimiter
 * semantics other stores must match.
 */
export class MemoryObjectStore implements ObjectStore {
	private readonly objects = new Map<
		string,
		{ size: number; chunks: Uint8Array[] }
	>();

	async get(key: string): Promise<Uint8Array | null> {
		const data = this.objects.get(key);
		return data ? this.slice(data, 0, data.size - 1) : null;
	}

	async getRange(
		key: string,
		start: number,
		end: number,
	): Promise<Uint8Array | null> {
		const data = this.objects.get(key);
		return data ? this.slice(data, start, end) : null;
	}

	private slice(
		data: { size: number; chunks: Uint8Array[] },
		start: number,
		end: number,
	): Uint8Array {
		const from = Math.max(
			0,
			Math.min(start < 0 ? data.size + start : start, data.size),
		);
		const stop = end + 1;
		const to = Math.max(
			0,
			Math.min(stop < 0 ? data.size + stop : stop, data.size),
		);
		const out = new Uint8Array(Math.max(0, to - from));
		let offset = 0;
		for (const chunk of data.chunks) {
			if (offset >= to) break;
			const next = offset + chunk.length;
			if (next > from && out.length > 0) {
				out.set(
					chunk.subarray(Math.max(0, from - offset), to - offset),
					Math.max(0, offset - from),
				);
			}
			offset = next;
		}
		return out;
	}

	async getStream(
		key: string,
		range?: { start: number; end: number },
	): Promise<ReadableStream<Uint8Array> | null> {
		const data = this.objects.get(key);
		if (!data) return null;
		const start = range?.start ?? 0;
		const end = Math.min(range?.end ?? data.size - 1, data.size - 1);
		let index = 0;
		let offset = 0;
		let position = 0;
		return new ReadableStream({
			pull(controller) {
				while (offset + position <= end && end >= start) {
					const chunk = data.chunks[index];
					if (!chunk) break;
					const from = Math.max(start - offset, position);
					const to = Math.min(end - offset + 1, chunk.length, from + 64 * 1024);
					if (to < chunk.length && to > from) {
						position = to;
						controller.enqueue(chunk.slice(from, to));
						return;
					}
					index++;
					offset += chunk.length;
					position = 0;
					if (to > from) {
						controller.enqueue(chunk.slice(from, to));
						return;
					}
				}
				controller.close();
			},
		});
	}

	async put(key: string, data: Uint8Array): Promise<void> {
		this.objects.set(key, { size: data.length, chunks: [data.slice()] });
	}

	async putStream(
		key: string,
		body: ReadableStream<Uint8Array>,
	): Promise<{ size: number }> {
		const reader = body.getReader();
		const chunks: Uint8Array[] = [];
		let size = 0;
		let used = 0;
		let part = new Uint8Array(64 * 1024);
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				for (let offset = 0; offset < value.length; ) {
					const length = Math.min(part.length - used, value.length - offset);
					part.set(value.subarray(offset, offset + length), used);
					used += length;
					offset += length;
					if (used === part.length) {
						chunks.push(part);
						part = new Uint8Array(part.length);
						used = 0;
					}
				}
				size += value.length;
			}
		} finally {
			reader.releaseLock();
		}
		if (used > 0) chunks.push(part.slice(0, used));
		this.objects.set(key, { size, chunks });
		return { size };
	}

	async copy(from: string, to: string): Promise<void> {
		const data = this.objects.get(from);
		if (!data) throw new Error(`Cannot copy missing object ${from}`);
		this.objects.set(to, data);
	}

	async delete(key: string): Promise<void> {
		this.objects.delete(key);
	}

	async head(key: string): Promise<ObjectStat | null> {
		const data = this.objects.get(key);
		return data ? { size: data.size } : null;
	}

	async list(prefix: string, options?: ListOptions): Promise<ListResult> {
		const delimiter = options?.delimiter;
		const limit = options?.limit ?? Number.POSITIVE_INFINITY;
		const objects: ListResult["objects"] = [];
		const prefixes = new Set<string>();

		for (const [key, data] of this.objects) {
			if (!key.startsWith(prefix)) continue;
			const rest = key.slice(prefix.length);
			if (delimiter !== undefined) {
				const idx = rest.indexOf(delimiter);
				if (idx !== -1) {
					prefixes.add(prefix + rest.slice(0, idx + delimiter.length));
				} else {
					objects.push({ key, size: data.size });
				}
			} else {
				objects.push({ key, size: data.size });
			}
			if (objects.length + prefixes.size >= limit) break;
		}

		return { objects, prefixes: [...prefixes] };
	}

	/** Number of stored objects (test convenience, not part of ObjectStore). */
	get size(): number {
		return this.objects.size;
	}
}
