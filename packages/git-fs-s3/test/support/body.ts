import { concat } from "../../src/edge-utils.js";

export async function bytesOf(
	body: Uint8Array | ReadableStream<Uint8Array>,
): Promise<Uint8Array<ArrayBuffer>> {
	if (body instanceof Uint8Array) return new Uint8Array(body);
	const reader = body.getReader();
	const chunks: Uint8Array[] = [];
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) return concat(...chunks);
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
}
