import {
	finishReleaseAssetUploadFn,
	startReleaseAssetUploadFn,
} from "@/server/releases";

export async function uploadReleaseAsset(
	repoId: number,
	releaseId: number,
	file: File,
): Promise<void> {
	const { assetId, partUrl, partSize } = await startReleaseAssetUploadFn({
		data: {
			repoId,
			releaseId,
			name: file.name,
			contentType: file.type || "application/octet-stream",
			size: file.size,
		},
	});
	const parts: { partNumber: number; etag: string }[] = [];
	for (let offset = 0; offset < file.size; offset += partSize) {
		const response = await fetch(
			partUrl.replace("{part_number}", String(parts.length + 1)),
			{ method: "PUT", body: file.slice(offset, offset + partSize) },
		);
		if (!response.ok) {
			throw new Error(
				`Uploading ${file.name} failed (HTTP ${response.status})`,
			);
		}
		parts.push(await response.json());
	}
	await finishReleaseAssetUploadFn({ data: { repoId, assetId, parts } });
}
