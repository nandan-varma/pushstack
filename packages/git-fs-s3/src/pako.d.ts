declare module "pako" {
	class Inflate {
		constructor(options: { windowBits: number; chunkSize: number });
		readonly ended: boolean;
		readonly msg: string;
		readonly strm: { avail_in: number };
		onData: (chunk: Uint8Array) => void;
		push(bytes: Uint8Array, mode: false): boolean;
	}

	const pako: { Inflate: typeof Inflate };
	export default pako;
}
