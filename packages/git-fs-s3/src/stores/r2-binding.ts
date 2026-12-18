/**
 * Cloudflare R2 Workers-binding object store (no S3 client, no XML parser).
 * Accepts the structural subset of `R2Bucket` this app's `env.STORAGE` provides,
 * so it stays edge-compatible and testable without Workers runtime types.
 */
import type {
	ListOptions,
	ListResult,
	ObjectStat,
	ObjectStore,
} from "../types.js";

export interface R2BindingObjectBody {
	readonly size: number;
	readonly body: ReadableStream<Uint8Array>;
	arrayBuffer(): Promise<ArrayBuffer>;
}

interface UploadedPart {
	partNumber: number;
	etag: string;
}

interface MultipartUpload {
	uploadPart(partNumber: number, value: Uint8Array): Promise<UploadedPart>;
	complete(parts: UploadedPart[]): Promise<unknown>;
	abort(): Promise<void>;
}

const PART_BYTES = 8 * 1024 * 1024;

export interface R2BucketBinding {
	get(
		key: string,
		options?: { range?: { offset: number; length?: number } },
	): Promise<R2BindingObjectBody | null>;
	put(
		key: string,
		value: Uint8Array | ArrayBuffer | ReadableStream | string,
	): Promise<unknown>;
	createMultipartUpload(key: string): Promise<MultipartUpload>;
	delete(keys: string | string[]): Promise<void>;
	head(key: string): Promise<{ size: number } | null>;
	list(options?: {
		prefix?: string;
		delimiter?: string;
		cursor?: string;
		limit?: number;
	}): Promise<{
		objects: Array<{ key: string; size: number }>;
		delimitedPrefixes?: string[];
		truncated: boolean;
		cursor?: string;
	}>;
}

export class R2BindingObjectStore implements ObjectStore {
	constructor(readonly bucket: R2BucketBinding) {}

	async get(key: string): Promise<Uint8Array | null> {
		const object = await this.bucket.get(key);
		if (!object) return null;
		return new Uint8Array(await object.arrayBuffer());
	}

	async getRange(
		key: string,
		start: number,
		end: number,
	): Promise<Uint8Array | null> {
		if (end < start) return new Uint8Array();
		const object = await this.bucket.get(key, {
			range: { offset: start, length: end - start + 1 },
		});
		if (!object) return null;
		return new Uint8Array(await object.arrayBuffer());
	}

	async getStream(
		key: string,
		range?: { start: number; end: number },
	): Promise<ReadableStream<Uint8Array> | null> {
		if (range && range.end < range.start) {
			return (await this.head(key))
				? new ReadableStream({ start: (controller) => controller.close() })
				: null;
		}
		const object = await this.bucket.get(
			key,
			range
				? {
						range: { offset: range.start, length: range.end - range.start + 1 },
					}
				: undefined,
		);
		return object?.body ?? null;
	}

	async put(key: string, data: Uint8Array): Promise<void> {
		await this.bucket.put(key, data);
	}

	async putStream(
		key: string,
		body: ReadableStream<Uint8Array>,
	): Promise<{ size: number }> {
		const part = new Uint8Array(PART_BYTES);
		const reader = body.getReader();
		const parts: UploadedPart[] = [];
		let upload: MultipartUpload | undefined;
		let used = 0;
		let size = 0;
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				for (let offset = 0; offset < value.length; ) {
					// Keep a full first part pending until we know this isn't a single put.
					if (used === part.length) {
						upload ??= await this.bucket.createMultipartUpload(key);
						parts.push(await upload.uploadPart(parts.length + 1, part));
						used = 0;
					}
					const length = Math.min(part.length - used, value.length - offset);
					part.set(value.subarray(offset, offset + length), used);
					used += length;
					offset += length;
				}
				size += value.length;
			}
			const last = part.subarray(0, used);
			if (upload) {
				parts.push(await upload.uploadPart(parts.length + 1, last));
				await upload.complete(parts);
			} else {
				await this.put(key, last);
			}
			return { size };
		} catch (error) {
			void reader.cancel(error).catch(() => {});
			try {
				await upload?.abort();
			} catch (abortError) {
				// Preserve the primary failure, including an ingest limit/format error.
				if (error instanceof Error && error.cause === undefined)
					error.cause = abortError;
			}
			throw error;
		} finally {
			reader.releaseLock();
		}
	}

	async delete(key: string): Promise<void> {
		await this.bucket.delete(key);
	}

	async head(key: string): Promise<ObjectStat | null> {
		const object = await this.bucket.head(key);
		return object ? { size: object.size } : null;
	}

	async list(prefix: string, options?: ListOptions): Promise<ListResult> {
		const objects: ListResult["objects"] = [];
		const prefixes = new Set<string>();
		const limit = options?.limit;
		let cursor: string | undefined;
		do {
			const page = await this.bucket.list({
				prefix,
				delimiter: options?.delimiter,
				cursor,
				limit: limit !== undefined ? Math.min(limit, 1000) : undefined,
			});
			for (const object of page.objects) {
				objects.push({ key: object.key, size: object.size });
			}
			for (const p of page.delimitedPrefixes ?? []) {
				prefixes.add(p);
			}
			if (limit !== undefined && objects.length + prefixes.size >= limit) {
				break;
			}
			if (!page.truncated) break;
			cursor = page.cursor;
		} while (cursor);
		return { objects, prefixes: [...prefixes] };
	}

	/**
	 * Server-side-streamed copy using the binding's body stream (the Workers
	 * R2 binding has no CopyObject API); replaces S3 CopyObject for forks,
	 * renames and transfers.
	 */
	async copy(from: string, to: string): Promise<void> {
		const object = await this.bucket.get(from);
		if (!object) throw new Error(`Cannot copy missing object ${from}`);
		await this.bucket.put(to, object.body);
	}
}

export function createR2BindingStore(
	bucket: R2BucketBinding,
): R2BindingObjectStore {
	return new R2BindingObjectStore(bucket);
}
