import { describe, expect, it } from "vitest";
import {
	pktLine,
	pktLineBuffer,
	sideBandPackfile,
	sideBandStream,
} from "../../src/http/pkt-line.js";
import { concat, decodeAscii } from "../../src/index.js";

import { bytesOf } from "../support/body.js";

/** Largest body a four-hex-digit length prefix can describe: 0xffff - 4. */
const MAX_BODY = 0xffff - 4;

describe("pktLine / pktLineBuffer", () => {
	it("frames the largest legal body with an ffff length prefix", () => {
		const framed = pktLineBuffer(new Uint8Array(MAX_BODY));
		expect(framed.length).toBe(MAX_BODY + 4);
		expect(decodeAscii(framed.subarray(0, 4))).toBe("ffff");
	});

	it("throws above the protocol limit instead of emitting a malformed frame", () => {
		expect(() => pktLineBuffer(new Uint8Array(MAX_BODY + 1))).toThrow(
			/65532 bytes exceeds the protocol limit of 65531/,
		);
		expect(() => pktLine("x".repeat(MAX_BODY + 1))).toThrow(
			/65532 bytes exceeds the protocol limit of 65531/,
		);
	});

	it("keeps chunking side-band data at the unchanged chunk size", () => {
		// SIDE_BAND_MAX_CHUNK (65515) plus the 0x01 band byte is 65516 body,
		// 65520 total = "fff0" — still a legal pkt-line.
		const framed = sideBandPackfile(new Uint8Array(65515));
		expect(decodeAscii(framed.subarray(0, 4))).toBe("fff0");
		expect(framed[4]).toBe(1);
	});
});

it("re-frames chunks that cross side-band boundaries at odd offsets", async () => {
	const pack = new Uint8Array(2 * 65515 + 71).map((_, i) => i % 251);
	const input = new ReadableStream<Uint8Array<ArrayBuffer>>({
		start(controller) {
			for (const [from, to] of [
				[0, 5],
				[5, 65519],
				[65519, 87071],
				[87071, pack.length],
			] as const) {
				controller.enqueue(pack.subarray(from, to));
			}
			controller.close();
		},
	});
	const prefix = pktLine("NAK\n");
	expect(await bytesOf(sideBandStream(input, prefix))).toEqual(
		concat(prefix, sideBandPackfile(pack)),
	);
});
