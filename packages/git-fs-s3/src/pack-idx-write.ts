import { fromHex } from "./edge-utils.js";
import { OID_BYTES } from "./pack-entry.js";
import { Sha1 } from "./sha1.js";

export interface PackIdxEntry {
	oid: string;
	crc32: number;
	offset: number;
}

export function writePackIdx(
	entries: PackIdxEntry[],
	packChecksum: Uint8Array,
): Uint8Array<ArrayBuffer> {
	if (packChecksum.length !== OID_BYTES) {
		throw new RangeError("Invalid pack checksum length");
	}
	const sorted = [...entries].sort((a, b) =>
		a.oid < b.oid ? -1 : a.oid > b.oid ? 1 : 0,
	);
	const names = 8 + 256 * 4;
	const crcs = names + sorted.length * OID_BYTES;
	const offsets = crcs + sorted.length * 4;
	const trailer = offsets + sorted.length * 4;
	const idx = new Uint8Array(trailer + 2 * OID_BYTES);
	const view = new DataView(idx.buffer);
	view.setUint32(0, 0xff744f63);
	view.setUint32(4, 2);
	const frequency = new Uint32Array(256);
	for (const [i, entry] of sorted.entries()) {
		if (!/^[0-9a-f]{40}$/.test(entry.oid)) {
			throw new RangeError("Invalid pack index object ID");
		}
		if (
			!Number.isInteger(entry.offset) ||
			entry.offset < 0 ||
			entry.offset > 0x7fffffff
		) {
			throw new RangeError("Pack index offset does not fit in 31 bits");
		}
		const oid = fromHex(entry.oid);
		const first = oid[0] as number;
		frequency[first] = (frequency[first] as number) + 1;
		idx.set(oid, names + i * OID_BYTES);
		view.setUint32(crcs + i * 4, entry.crc32);
		view.setUint32(offsets + i * 4, entry.offset);
	}
	let count = 0;
	for (const [byte, objects] of frequency.entries()) {
		count += objects;
		view.setUint32(8 + byte * 4, count);
	}
	idx.set(packChecksum, trailer);
	const checksum = new Sha1().update(idx.subarray(0, trailer + OID_BYTES));
	idx.set(checksum.digest(), trailer + OID_BYTES);
	return idx;
}
