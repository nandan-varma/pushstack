export class Sha1 {
	private readonly state = new Uint32Array([
		0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0,
	]);
	private readonly words = new Uint32Array(80);
	private readonly tail = new Uint8Array(64);
	private size = 0;
	private result?: Uint8Array;

	update(bytes: Uint8Array): this {
		if (this.result) throw new Error("SHA-1 has already been finalized");
		const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		let used = this.size % 64;
		this.size += bytes.length;
		let offset = 0;
		if (used > 0) {
			offset = Math.min(64 - used, bytes.length);
			this.tail.set(bytes.subarray(0, offset), used);
			used += offset;
			if (used < 64) return this;
			this.block(new DataView(this.tail.buffer), 0);
		}
		while (offset + 64 <= bytes.length) {
			this.block(view, offset);
			offset += 64;
		}
		if (offset < bytes.length) this.tail.set(bytes.subarray(offset));
		return this;
	}

	digest(): Uint8Array {
		if (this.result) return this.result.slice();
		const used = this.size % 64;
		const padding = new Uint8Array(used < 56 ? 64 : 128);
		padding.set(this.tail.subarray(0, used));
		padding[used] = 0x80;
		const view = new DataView(padding.buffer);
		view.setUint32(padding.length - 8, Math.floor(this.size / 0x20000000));
		view.setUint32(padding.length - 4, this.size * 8);
		this.block(view, 0);
		if (padding.length === 128) this.block(view, 64);
		this.result = new Uint8Array(20);
		const output = new DataView(this.result.buffer);
		for (let i = 0; i < 5; i++)
			output.setUint32(i * 4, this.state[i] as number);
		return this.result.slice();
	}

	private block(view: DataView, offset: number): void {
		const w = this.words;
		for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4);
		for (let i = 16; i < 80; i++) {
			w[i] = rotate(
				(w[i - 3] as number) ^
					(w[i - 8] as number) ^
					(w[i - 14] as number) ^
					(w[i - 16] as number),
				1,
			);
		}
		let a = this.state[0] as number;
		let b = this.state[1] as number;
		let c = this.state[2] as number;
		let d = this.state[3] as number;
		let e = this.state[4] as number;
		for (let i = 0; i < 80; i++) {
			let f: number;
			let k: number;
			if (i < 20) {
				f = (b & c) | (~b & d);
				k = 0x5a827999;
			} else if (i < 40) {
				f = b ^ c ^ d;
				k = 0x6ed9eba1;
			} else if (i < 60) {
				f = (b & c) | (b & d) | (c & d);
				k = 0x8f1bbcdc;
			} else {
				f = b ^ c ^ d;
				k = 0xca62c1d6;
			}
			const next = (rotate(a, 5) + f + e + k + (w[i] as number)) | 0;
			e = d;
			d = c;
			c = rotate(b, 30);
			b = a;
			a = next;
		}
		this.state[0] = (this.state[0] as number) + a;
		this.state[1] = (this.state[1] as number) + b;
		this.state[2] = (this.state[2] as number) + c;
		this.state[3] = (this.state[3] as number) + d;
		this.state[4] = (this.state[4] as number) + e;
	}
}

function rotate(word: number, bits: number): number {
	return (word << bits) | (word >>> (32 - bits));
}
