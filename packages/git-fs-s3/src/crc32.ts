const table = new Uint32Array(256);
for (let i = 0; i < table.length; i++) {
	let word = i;
	for (let bit = 0; bit < 8; bit++) {
		word = (word >>> 1) ^ (word & 1 ? 0xedb88320 : 0);
	}
	table[i] = word;
}

export function crc32(bytes: Uint8Array, previous = 0): number {
	let crc = ~previous;
	for (let i = 0; i < bytes.length; i++) {
		const index = (crc ^ (bytes[i] as number)) & 0xff;
		crc = (crc >>> 8) ^ (table[index] as number);
	}
	return ~crc >>> 0;
}
