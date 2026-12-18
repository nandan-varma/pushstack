/**
 * Storing a pack that is built as a stream (repack, consolidation): streamed
 * into a temporary key, named by its checksum once that is known, then
 * indexed. The index is written last, so a pack only becomes visible to
 * readers once it is complete.
 */
import { toHex } from "./edge-utils.js";
import { rawFs } from "./http/types.js";
import type { Repo } from "./ops/types.js";
import { packFileName } from "./pack-files.js";
import { writePackIdx } from "./pack-idx-write.js";
import type { BuiltPack } from "./pack-writer.js";
import { invalidatePackedObjects } from "./packed-objects-fs.js";

export interface StoredPack {
	base: string;
	packKey: string;
	idxKey: string;
	size: number;
	objectCount: number;
	/** An identical pack (same checksum) was already stored and left alone. */
	preexisting: boolean;
}

export async function storeStreamedPack(
	repo: Repo,
	built: {
		stream: ReadableStream<Uint8Array<ArrayBuffer>>;
		built: Promise<BuiltPack>;
	},
): Promise<StoredPack> {
	const fsp = rawFs(repo);
	if (!fsp.putStream || !fsp.copy) {
		throw new TypeError(
			"Storing a streamed pack needs a store with streaming writes (`putStream`, `copy`)",
		);
	}
	const tempKey = `${repo.gitdir}/incoming/${crypto.randomUUID()}.pack`;
	const packDir = `${repo.gitdir}/objects/pack`;
	try {
		await fsp.putStream(tempKey, built.stream);
		const info = await built.built;
		const base = `pack-${toHex(info.checksum)}`;
		const packKey = `${packDir}/${packFileName(base, "pack")}`;
		const idxKey = `${packDir}/${packFileName(base, "idx")}`;
		const present = await fsp.readdir(packDir).catch(() => [] as string[]);
		const preexisting =
			present.includes(packFileName(base, "pack")) &&
			present.includes(packFileName(base, "idx"));
		if (!preexisting) {
			await fsp.copy(tempKey, packKey);
			await fsp.writeFile(idxKey, writePackIdx(info.entries, info.checksum));
		}
		invalidatePackedObjects(repo);
		return {
			base,
			packKey,
			idxKey,
			size: info.size,
			objectCount: info.entries.length,
			preexisting,
		};
	} finally {
		await fsp.unlink(tempKey).catch(() => {});
	}
}
