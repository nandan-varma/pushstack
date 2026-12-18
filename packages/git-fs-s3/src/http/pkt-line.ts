/**
 * Git pkt-line framing (smart HTTP protocol wire format).
 *
 * Edge-compatible: uses Uint8Array instead of Buffer.
 */

import { concat, decodeAscii, decodeUtf8, encodeUtf8 } from "../edge-utils.js";

/** Flush packet: exactly four zero bytes. */
export const FLUSH: Uint8Array<ArrayBuffer> = new Uint8Array([
	0x30, 0x30, 0x30, 0x30,
]);

/**
 * A pkt-line length prefix is four hex digits, so 0xffff (65535) bytes total
 * is the most a frame can describe — a body of 65531. Callers with longer
 * payloads must chunk them (see {@link sideBandPackfile}); framing one here
 * would emit a five-digit prefix no client can parse.
 */
const PKT_LINE_MAX_BODY = 0xffff - 4;

function assertPktLineFits(bodyLength: number): void {
	if (bodyLength > PKT_LINE_MAX_BODY) {
		throw new Error(
			`pkt-line body of ${bodyLength} bytes exceeds the protocol limit of ${PKT_LINE_MAX_BODY} bytes (0xffff total, including the 4-hex-digit length prefix)`,
		);
	}
}

/**
 * Frame a UTF-8 string as one pkt-line. The 65531-byte body limit is a
 * property of pkt-line framing, not of this function: the length prefix is
 * fixed at four hex digits, so a longer frame is unparseable rather than
 * merely unusual.
 */
export function pktLine(data: string): Uint8Array<ArrayBuffer> {
	const body = encodeUtf8(data);
	assertPktLineFits(body.length);
	const len = (body.length + 4).toString(16).padStart(4, "0");
	return concat(encodeUtf8(len), body);
}

/**
 * Frame raw bytes as one pkt-line. Throws above the 65531-byte body limit of
 * the framing itself (see {@link pktLine}) instead of emitting a malformed
 * frame.
 */
export function pktLineBuffer(body: Uint8Array): Uint8Array<ArrayBuffer> {
	assertPktLineFits(body.length);
	const len = (body.length + 4).toString(16).padStart(4, "0");
	return concat(encodeUtf8(len), body);
}

/** Decode pkt-lines to strings; `null` marks a flush-pkt. Stops on garbage. */
export function parsePktLines(buf: Uint8Array): Array<string | null> {
	const lines: Array<string | null> = [];
	let pos = 0;
	while (pos + 4 <= buf.length) {
		const len = Number.parseInt(decodeAscii(buf.subarray(pos, pos + 4)), 16);
		if (len === 0) {
			lines.push(null);
			pos += 4;
		} else if (len >= 4) {
			lines.push(decodeUtf8(buf.subarray(pos + 4, pos + len)));
			pos += len;
		} else {
			break;
		}
	}
	return lines;
}

/**
 * Per the git protocol, once side-band-64k has been negotiated, packfile
 * bytes in the upload-pack response must be chunked into pkt-lines each
 * prefixed with a control byte (0x01 = packfile data), terminated by a
 * flush-pkt. Without this, clients that don't special-case "no side-band" —
 * e.g. isomorphic-git's GitSideBand.demux, which always treats the response
 * as side-band-framed — misparse the raw packfile bytes as bogus pkt-line
 * length headers and spin forever. (Native `git` tolerates a raw unframed
 * stream when side-band isn't negotiated, so this only surfaces with
 * isomorphic-git as the HTTP client.)
 */
const SIDE_BAND_MAX_CHUNK = 65515;

function sideBand(band: 1 | 2, data: Uint8Array): Uint8Array[] {
	const parts: Uint8Array[] = [];
	for (let offset = 0; offset < data.length; offset += SIDE_BAND_MAX_CHUNK) {
		const chunk = data.subarray(offset, offset + SIDE_BAND_MAX_CHUNK);
		parts.push(pktLineBuffer(concat(new Uint8Array([band]), chunk)));
	}
	return parts;
}

export function sideBandPackfile(
	packData: Uint8Array,
): Uint8Array<ArrayBuffer> {
	return concat(...sideBand(1, packData), FLUSH);
}

/** Band-2 progress or error text: what git prints as `remote: …` lines. */
export function sideBandProgress(text: string): Uint8Array<ArrayBuffer> {
	return concat(...sideBand(2, new TextEncoder().encode(text)));
}

/**
 * {@link sideBandPackfile} for a stream: `prefix` (the NAK/ACK line) first,
 * then the pack re-cut into band-1 pkt-lines of at most 65515 bytes each, then
 * a flush-pkt. Nothing is held beyond one output frame, so a pack of any size
 * passes through in constant memory.
 */
export function sideBandStream(
	pack: ReadableStream<Uint8Array<ArrayBuffer>>,
	prefix: Uint8Array<ArrayBuffer>,
): ReadableStream<Uint8Array<ArrayBuffer>> {
	const reader = pack.getReader();
	let sentPrefix = false;
	let finished = false;
	// Bytes carried over so every frame but the last is full.
	let carry: Uint8Array = new Uint8Array(0);
	return new ReadableStream<Uint8Array<ArrayBuffer>>({
		async pull(controller) {
			if (!sentPrefix) {
				sentPrefix = true;
				controller.enqueue(prefix);
				return;
			}
			if (finished) return;
			try {
				for (;;) {
					const { done, value } = await reader.read();
					if (done) {
						finished = true;
						if (carry.length > 0) {
							controller.enqueue(
								pktLineBuffer(concat(new Uint8Array([1]), carry)),
							);
							carry = new Uint8Array(0);
						}
						controller.enqueue(FLUSH);
						controller.close();
						return;
					}
					const data = carry.length > 0 ? concat(carry, value) : value;
					let offset = 0;
					let emitted = false;
					while (data.length - offset >= SIDE_BAND_MAX_CHUNK) {
						controller.enqueue(
							pktLineBuffer(
								concat(
									new Uint8Array([1]),
									data.subarray(offset, offset + SIDE_BAND_MAX_CHUNK),
								),
							),
						);
						offset += SIDE_BAND_MAX_CHUNK;
						emitted = true;
					}
					carry = data.slice(offset);
					if (emitted) return;
				}
			} catch (error) {
				controller.error(error);
			}
		},
		cancel: (reason) => reader.cancel(reason),
	});
}
