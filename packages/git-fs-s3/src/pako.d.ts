declare module "pako" {
	class Inflate {
		constructor(options: { windowBits: number; chunkSize: number });
		readonly ended: boolean;
		readonly msg: string;
		readonly strm: { avail_in: number };
		onData: (chunk: Uint8Array) => void;
		/** `false` buffers output; 2 (`Z_SYNC_FLUSH`) emits all the input yields. */
		push(bytes: Uint8Array, mode: false | 2): boolean;
	}

	const pako: { Inflate: typeof Inflate };
	export default pako;
}
