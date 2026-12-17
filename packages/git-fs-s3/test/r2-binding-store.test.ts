import { describe, expect, it } from "vitest";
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
		expect(new TextDecoder().decode((await store.get("a/b.txt"))!)).toBe(
			"hello world",
		);
		expect(
			new TextDecoder().decode((await store.getRange("a/b.txt", 0, 4))!),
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
		expect(new TextDecoder().decode((await store.get("to"))!)).toBe(
			"stream me",
		);
	});
});
