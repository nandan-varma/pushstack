import assert from "node:assert/strict";
import { describe, expect, it, vi } from "vitest";
import {
	createR2BindingStore,
	type R2BindingObjectBody,
	type R2BucketBinding,
} from "../src/stores/r2-binding.js";

function fakeBucket(): R2BucketBinding & { data: Map<string, Uint8Array> } {
	const data = new Map<string, Uint8Array>();
	const bucket: R2BucketBinding = {
		async get(key, options) {
			const value = data.get(key);
			if (!value) return null;
			const bytes = options?.range
				? value.slice(
						options.range.offset,
						options.range.offset + (options.range.length ?? value.length),
					)
				: value;
			const copy = new Uint8Array(bytes);
			return {
				size: value.length,
				body: new Blob([copy.buffer]).stream() as ReadableStream<Uint8Array>,
				arrayBuffer: async () => copy.buffer,
			} satisfies R2BindingObjectBody;
		},
		async put(key, value) {
			if (value instanceof Uint8Array) data.set(key, value.slice());
			else if (value instanceof ArrayBuffer)
				data.set(key, new Uint8Array(value.slice(0)));
			else if (typeof value === "string")
				data.set(key, new TextEncoder().encode(value));
			else {
				const reader = (value as ReadableStream<Uint8Array>).getReader();
				const chunks: Uint8Array[] = [];
				for (;;) {
					const { done, value: chunk } = await reader.read();
					if (done) break;
					chunks.push(chunk);
				}
				const total = chunks.reduce((n, c) => n + c.length, 0);
				const out = new Uint8Array(total);
				let offset = 0;
				for (const chunk of chunks) {
					out.set(chunk, offset);
					offset += chunk.length;
				}
				data.set(key, out);
			}
		},
		async createMultipartUpload(key) {
			const parts: Uint8Array[] = [];
			return {
				async uploadPart(partNumber, value) {
					parts[partNumber - 1] = value.slice();
					return { partNumber, etag: String(partNumber) };
				},
				async complete(uploaded) {
					const out = new Uint8Array(
						parts.reduce((size, part) => size + part.length, 0),
					);
					let offset = 0;
					for (const { partNumber } of uploaded) {
						const part = parts[partNumber - 1];
						assert(part);
						out.set(part, offset);
						offset += part.length;
					}
					data.set(key, out);
				},
				async abort() {
					parts.length = 0;
				},
			};
		},
		async delete(keys) {
			for (const key of typeof keys === "string" ? [keys] : keys)
				data.delete(key);
		},
		async head(key) {
			const value = data.get(key);
			return value ? { size: value.length } : null;
		},
		async list(options) {
			const all = [...data.entries()]
				.filter(([key]) => key.startsWith(options?.prefix ?? ""))
				.sort(([a], [b]) => a.localeCompare(b));
			const start = options?.cursor ? Number(options.cursor) : 0;
			const pageSize = options?.limit ?? all.length;
			const page = all.slice(start, start + pageSize);
			const objects: Array<{ key: string; size: number }> = [];
			const prefixes = new Set<string>();
			const prefix = options?.prefix ?? "";
			for (const [key, value] of page) {
				if (options?.delimiter) {
					const rest = key.slice(prefix.length);
					const at = rest.indexOf(options.delimiter);
					if (at >= 0) {
						prefixes.add(prefix + rest.slice(0, at + options.delimiter.length));
						continue;
					}
				}
				objects.push({ key, size: value.length });
			}
			const next = start + pageSize;
			return {
				objects,
				delimitedPrefixes: [...prefixes],
				truncated: next < all.length,
				cursor: next < all.length ? String(next) : undefined,
			};
		},
	};
	return Object.assign(bucket, { data });
}

describe("R2BindingObjectStore", () => {
	it("reads, ranges, heads, puts and deletes through the binding", async () => {
		const bucket = fakeBucket();
		const store = createR2BindingStore(bucket);
		await store.put("a/b.txt", new TextEncoder().encode("hello world"));
		expect((await store.head("a/b.txt"))?.size).toBe(11);
		expect(
			new TextDecoder().decode((await store.get("a/b.txt")) ?? undefined),
		).toBe("hello world");
		expect(
			new TextDecoder().decode(
				(await store.getRange("a/b.txt", 0, 4)) ?? undefined,
			),
		).toBe("hello");
		expect(await store.get("missing")).toBeNull();
		await store.delete("a/b.txt");
		expect(await store.head("a/b.txt")).toBeNull();
	});

	it("paginates list results, supports delimiters and limits", async () => {
		const bucket = fakeBucket();
		const store = createR2BindingStore(bucket);
		for (const key of ["p/1", "p/2", "p/3", "p/sub/4"]) {
			await store.put(key, new Uint8Array([1]));
		}
		const all = await store.list("p/");
		expect(all.objects.map((o) => o.key)).toEqual([
			"p/1",
			"p/2",
			"p/3",
			"p/sub/4",
		]);
		const delimited = await store.list("p/", { delimiter: "/" });
		expect(delimited.objects.map((o) => o.key)).toEqual(["p/1", "p/2", "p/3"]);
		expect(delimited.prefixes).toEqual(["p/sub/"]);
		const limited = await store.list("p/", { limit: 2 });
		expect(limited.objects).toHaveLength(2);
	});

	it("copies an object by streaming the binding body", async () => {
		const bucket = fakeBucket();
		const store = createR2BindingStore(bucket);
		await store.put("from", new TextEncoder().encode("stream me"));
		await bucket.put("to", new TextEncoder().encode(""));
		// copy uses get + put(body stream)
		await store.copy("from", "to");
		expect(new TextDecoder().decode((await store.get("to")) ?? undefined)).toBe(
			"stream me",
		);
	});
});

describe("R2 streams", () => {
	const MiB = 1024 * 1024;

	function body(sizes: number[]): ReadableStream<Uint8Array> {
		let index = 0;
		return new ReadableStream({
			pull(controller) {
				const size = sizes[index++];
				if (size === undefined) controller.close();
				else controller.enqueue(new Uint8Array(size).fill(index));
			},
		});
	}

	it.each([23, 8 * MiB])("uses one put for a %i-byte body", async (size) => {
		const bucket = fakeBucket();
		const multipart = vi.spyOn(bucket, "createMultipartUpload");
		const put = vi.spyOn(bucket, "put");
		const store = createR2BindingStore(bucket);
		expect(await store.putStream("one", body([size - 1, 0, 1]))).toEqual({
			size,
		});
		expect(put).toHaveBeenCalledTimes(1);
		expect(multipart).not.toHaveBeenCalled();
		expect(bucket.data.get("one")?.length).toBe(size);
	});

	it("uploads equal parts followed by a shorter tail and preserves bytes", async () => {
		const bucket = fakeBucket();
		const create = bucket.createMultipartUpload.bind(bucket);
		const sizes: number[] = [];
		const multipart = vi
			.spyOn(bucket, "createMultipartUpload")
			.mockImplementation(async (key) => {
				const upload = await create(key);
				const uploadPart = upload.uploadPart;
				upload.uploadPart = (number, value) => {
					sizes.push(value.length);
					return uploadPart(number, value);
				};
				return upload;
			});
		const put = vi.spyOn(bucket, "put");
		const store = createR2BindingStore(bucket);
		const size = 16 * MiB + 65;
		expect(
			await store.putStream("many", body([7 * MiB, 4 * MiB, 5 * MiB + 65])),
		).toEqual({ size });
		expect(sizes).toEqual([8 * MiB, 8 * MiB, 65]);
		expect(multipart).toHaveBeenCalledOnce();
		expect(put).not.toHaveBeenCalled();
		const bytes = bucket.data.get("many");
		assert(bytes);
		expect([
			bytes[0],
			bytes[7 * MiB - 1],
			bytes[7 * MiB],
			bytes[11 * MiB - 1],
			bytes[11 * MiB],
			bytes[size - 1],
		]).toEqual([1, 1, 2, 2, 3, 3]);
	});

	it.each(["upload", "source", "complete"])(
		"aborts multipart when %s fails",
		async (failure) => {
			const bucket = fakeBucket();
			const error = new Error("failed");
			const abort = vi.fn(async () => {});
			const complete = vi.fn(async () => {
				throw error;
			});
			const uploadPart = vi.fn(async (partNumber: number) => {
				if (failure === "upload") throw error;
				return { partNumber, etag: String(partNumber) };
			});
			vi.spyOn(bucket, "createMultipartUpload").mockResolvedValue({
				uploadPart,
				complete,
				abort,
			});
			const store = createR2BindingStore(bucket);
			const input =
				failure === "source"
					? new ReadableStream<Uint8Array>(
							{
								start(controller) {
									controller.enqueue(new Uint8Array(8 * MiB + 1));
								},
								pull(controller) {
									controller.error(error);
								},
							},
							{ highWaterMark: 0 },
						)
					: body([8 * MiB + 1]);
			await expect(store.putStream("failed", input)).rejects.toBe(error);
			expect(abort).toHaveBeenCalledOnce();
			expect(bucket.data.has("failed")).toBe(false);
		},
	);

	it("opens whole and inclusive range streams without falling back to get", async () => {
		const bucket = fakeBucket();
		const getBucket = vi.spyOn(bucket, "get");
		const store = createR2BindingStore(bucket);
		const get = vi.spyOn(store, "get");
		await store.put("key", new TextEncoder().encode("abcdef"));
		expect(await new Response(await store.getStream("key")).text()).toBe(
			"abcdef",
		);
		expect(
			await new Response(
				await store.getStream("key", { start: 2, end: 4 }),
			).text(),
		).toBe("cde");
		expect(getBucket).toHaveBeenLastCalledWith("key", {
			range: { offset: 2, length: 3 },
		});
		expect(await store.getStream("missing")).toBeNull();
		expect(get).not.toHaveBeenCalled();
	});

	it("returns the original 40 MiB stream without materializing an array buffer", async () => {
		const bucket = fakeBucket();
		const arrayBuffer = vi.fn(async () => {
			throw new Error("attempt to read whole object");
		});
		const data = body(Array<number>(40).fill(MiB));
		vi.spyOn(bucket, "get").mockResolvedValue({
			size: 40 * MiB,
			body: data,
			arrayBuffer,
		});
		const store = createR2BindingStore(bucket);
		const get = vi.spyOn(store, "get");
		const result = await store.getStream("large");
		expect(result).toBe(data);
		assert(result);
		const reader = result.getReader();
		let total = 0;
		for (;;) {
			const { value, done } = await reader.read();
			if (done) break;
			expect(value.length).toBe(MiB);
			total += value.length;
		}
		expect(total).toBe(40 * MiB);
		expect(arrayBuffer).not.toHaveBeenCalled();
		expect(get).not.toHaveBeenCalled();
	});
});
