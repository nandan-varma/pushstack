import { RELEASE_ASSET_PART_BYTES, routes } from "@pushstack/api-contract";
import { MAX_RELEASE_ASSET_BYTES, MAX_RELEASE_ASSETS } from "#/lib/limits";
import { API_PREFIX } from "./api/http";
import { downloadNotFound, resolveDownloader } from "./download-auth";
import { releaseAssetStorage } from "./git-fs";
import { getReleaseAssetKey, ownerKeyOf } from "./git-storage-naming";
import { logError } from "./perf-log";
import {
	type ReleaseMultipartUpload,
	releaseMultipartBucket,
	type UploadedReleasePart,
} from "./release-multipart";
import {
	type AssetStorageRow,
	claimAssetFinish,
	countAssets,
	createAssetRow,
	DuplicateAssetError,
	deleteAssetRow,
	deleteStaleAssets,
	findDraftReleaseByTag,
	findReleaseByTag,
	incrementDownloadCount,
	markAssetUploaded,
	type ReleaseAssetRow,
	setAssetMultipart,
} from "./release-store";
import { getAccessForRepository } from "./repo-access";
import { findRepositoryByName } from "./repository-lookup";

/** A problem with an upload, in GitHub's 422 vocabulary. */
export class AssetInputError extends Error {
	constructor(
		readonly field: string,
		readonly code: "invalid" | "already_exists" | "too_large" | "missing_field",
		message?: string,
	) {
		super(message ?? `Asset ${field} is ${code}`);
	}
}

type RepoKey = { name: string; owner: { login: string } };

const keyOf = (repo: RepoKey, assetId: number) =>
	getReleaseAssetKey(ownerKeyOf(repo), repo.name, assetId);
/** Names are file names: one path segment, no control characters. */
export function isValidAssetName(name: string): boolean {
	if (name === "." || name === ".." || /[/\\]/.test(name)) return false;
	for (const char of name) {
		const code = char.codePointAt(0) ?? 0;
		if (code < 0x20 || code === 0x7f) return false;
	}
	return true;
}

function validated(input: { name: string; label?: string | null }) {
	if (!isValidAssetName(input.name)) {
		throw new AssetInputError("name", "invalid");
	}
}

const UPLOAD_TTL_MS = 60 * 60 * 1000;
const uploadCutoff = () => new Date(Date.now() - UPLOAD_TTL_MS);

export function assetPartUrl(repo: RepoKey, assetId: number): string {
	const path = routes["repos/upload-release-asset-part"].path
		.replace("{owner}", repo.owner.login)
		.replace("{repo}", repo.name)
		.replace("{asset_id}", String(assetId));
	return API_PREFIX + path;
}

export async function reapStaleUploads(repo: RepoKey, releaseId: number) {
	await deleteReleaseAssetObjects(
		repo,
		await deleteStaleAssets(releaseId, uploadCutoff()),
	);
}

async function startMultipart(
	repo: RepoKey,
	input: Parameters<typeof createAssetRow>[0],
) {
	validated(input);
	await reapStaleUploads(repo, input.releaseId);
	if ((await countAssets(input.releaseId, true)) >= MAX_RELEASE_ASSETS) {
		throw new AssetInputError("release", "too_large", "Too many assets");
	}
	let id: number;
	try {
		id = await createAssetRow(input);
	} catch (error) {
		if (error instanceof DuplicateAssetError) {
			throw new AssetInputError("name", "already_exists");
		}
		throw error;
	}
	const key = keyOf(repo, id);
	let upload: ReleaseMultipartUpload | undefined;
	try {
		upload = await releaseMultipartBucket().createMultipartUpload(key);
		if (!(await setAssetMultipart(id, { key, uploadId: upload.uploadId }))) {
			throw new AssetInputError("asset", "invalid", "Asset was deleted");
		}
		return { id, upload };
	} catch (error) {
		await discardFailedUpload(repo, id, upload);
		throw error;
	}
}

export async function startAssetUpload(
	repo: RepoKey,
	input: Omit<Parameters<typeof createAssetRow>[0], "state">,
): Promise<number> {
	if (input.size <= 0 || input.size > MAX_RELEASE_ASSET_BYTES) {
		throw new AssetInputError("size", "too_large");
	}
	return (await startMultipart(repo, { ...input, state: "open" })).id;
}

function openMultipart(repo: RepoKey, asset: ReleaseAssetRow) {
	if (
		asset.state !== "open" ||
		asset.updatedAt < uploadCutoff() ||
		asset.multipart?.key !== keyOf(repo, asset.id)
	) {
		throw new AssetInputError("asset", "invalid", "Upload is no longer open");
	}
	return releaseMultipartBucket().resumeMultipartUpload(
		asset.multipart.key,
		asset.multipart.uploadId,
	);
}

function declaredSize(request: Request, max: number): number | undefined {
	const header = request.headers.get("content-length");
	if (header === null) return undefined;
	const size = Number(header);
	if (!Number.isSafeInteger(size) || size < 0) {
		throw new AssetInputError("size", "invalid");
	}
	if (size > max) throw new AssetInputError("size", "too_large");
	return size;
}

/** A single part buffer reused after the caller has awaited its R2 upload. */
async function* readParts(request: Request, max: number) {
	if (!request.body) return;
	const reader = request.body.getReader();
	const buffer = new Uint8Array(Math.min(max, RELEASE_ASSET_PART_BYTES));
	let total = 0;
	let used = 0;
	let ended = false;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) {
				ended = true;
				break;
			}
			total += value.byteLength;
			if (total > max) throw new AssetInputError("size", "too_large");
			let offset = 0;
			while (offset < value.byteLength) {
				const chunk = value.subarray(offset, offset + buffer.byteLength - used);
				buffer.set(chunk, used);
				used += chunk.byteLength;
				offset += chunk.byteLength;
				if (used === buffer.byteLength) {
					yield buffer;
					used = 0;
				}
			}
		}
		if (used > 0) yield buffer.subarray(0, used);
	} finally {
		if (!ended) await reader.cancel().catch(() => {});
		reader.releaseLock();
	}
}

export async function uploadAssetPart(
	repo: RepoKey,
	asset: ReleaseAssetRow,
	partNumber: number,
	request: Request,
): Promise<UploadedReleasePart> {
	const upload = openMultipart(repo, asset);
	const remaining = asset.size - (partNumber - 1) * RELEASE_ASSET_PART_BYTES;
	if (!Number.isInteger(partNumber) || partNumber < 1 || remaining <= 0) {
		throw new AssetInputError("part_number", "invalid");
	}
	const expected = Math.min(remaining, RELEASE_ASSET_PART_BYTES);
	declaredSize(request, expected);

	// Check EOF before writing, so an oversized part cannot change its ETag.
	let bytes: Uint8Array | undefined;
	for await (const part of readParts(request, expected)) bytes = part;
	if (bytes?.byteLength !== expected) {
		throw new AssetInputError("size", "invalid", "Unexpected part size");
	}
	return upload.uploadPart(partNumber, bytes);
}

async function completeAsset(
	repo: RepoKey,
	id: number,
	upload: ReleaseMultipartUpload,
	parts: UploadedReleasePart[],
	expected: number,
) {
	let size: number;
	try {
		({ size } = await upload.complete(parts));
		if (size !== expected) {
			throw new AssetInputError(
				"size",
				"invalid",
				"The uploaded size differs from the declared size",
			);
		}
	} catch (error) {
		await discardFailedUpload(repo, id, upload);
		throw error;
	}
	if (!(await markAssetUploaded(id, size))) {
		// Deletion can win after R2 completes but before the row is published.
		await releaseAssetStorage.delete(keyOf(repo, id));
		throw new AssetInputError("asset", "invalid", "Asset was deleted");
	}
}

export async function finishAssetUpload(
	repo: RepoKey,
	asset: ReleaseAssetRow,
	parts: UploadedReleasePart[],
): Promise<void> {
	const upload = openMultipart(repo, asset);
	const sorted = [...parts].sort((a, b) => a.partNumber - b.partNumber);
	if (
		sorted.length !== Math.ceil(asset.size / RELEASE_ASSET_PART_BYTES) ||
		sorted.some((part, index) => part.partNumber !== index + 1)
	) {
		throw new AssetInputError("parts", "invalid");
	}
	if (!(await claimAssetFinish(asset.id, uploadCutoff()))) {
		throw new AssetInputError("asset", "invalid", "Upload is no longer open");
	}
	await completeAsset(repo, asset.id, upload, sorted, asset.size);
}

/** The stock gh upload URL accepts a single streamed request. */
export async function streamAssetUpload(
	repo: RepoKey,
	input: Omit<Parameters<typeof createAssetRow>[0], "size" | "state">,
	request: Request,
): Promise<number> {
	const declared = declaredSize(request, MAX_RELEASE_ASSET_BYTES);
	if (declared === 0 || !request.body)
		throw new AssetInputError("size", "invalid");
	const { id, upload } = await startMultipart(repo, {
		...input,
		size: declared ?? 0,
		state: "finishing",
	});
	const parts: UploadedReleasePart[] = [];
	let size = 0;
	try {
		for await (const bytes of readParts(
			request,
			declared ?? MAX_RELEASE_ASSET_BYTES,
		)) {
			size += bytes.byteLength;
			parts.push(await upload.uploadPart(parts.length + 1, bytes));
		}
		if (size === 0 || (declared !== undefined && size !== declared)) {
			throw new AssetInputError("size", "invalid", "Unexpected upload size");
		}
	} catch (error) {
		await discardFailedUpload(repo, id, upload);
		throw error;
	}
	await completeAsset(repo, id, upload, parts, size);
	return id;
}

async function discardFailedUpload(
	repo: RepoKey,
	id: number,
	upload: ReleaseMultipartUpload | undefined,
) {
	await deleteAssetRow(id).catch((error: unknown) => {
		logError("release", `removing failed upload row ${id}`, error);
	});
	if (upload) {
		await deleteReleaseAssetObjects(repo, [
			{
				id,
				multipart: { key: keyOf(repo, id), uploadId: upload.uploadId },
			},
		]);
	}
}

async function discardAssetObjects(repo: RepoKey, asset: AssetStorageRow) {
	const { id, multipart } = asset;
	const key = multipart?.key ?? keyOf(repo, id);
	try {
		if (multipart) {
			await releaseMultipartBucket()
				.resumeMultipartUpload(key, multipart.uploadId)
				.abort();
		}
	} finally {
		await releaseAssetStorage.delete(key);
	}
}

export async function deleteAsset(repo: RepoKey, assetId: number) {
	const asset = await deleteAssetRow(assetId);
	if (asset) await discardAssetObjects(repo, asset);
}

/** Remove the objects of deleted assets (their rows are already gone). */
export async function deleteReleaseAssetObjects(
	repo: RepoKey,
	assets: AssetStorageRow[],
) {
	for (const asset of assets) {
		await discardAssetObjects(repo, asset).catch((error: unknown) => {
			logError("release", `deleting asset ${asset.id} failed`, error);
		});
	}
}

const CHUNK_BYTES = 2 * 1024 * 1024;

function byteStream(
	key: string,
	start: number,
	end: number,
): ReadableStream<Uint8Array> {
	let next = start;
	return new ReadableStream({
		async pull(controller) {
			if (next > end) return controller.close();
			const last = Math.min(next + CHUNK_BYTES - 1, end);
			const chunk = await releaseAssetStorage.getRange(key, next, last);
			if (!chunk) {
				return controller.error(new Error("Asset object is missing"));
			}
			controller.enqueue(chunk);
			next = last + 1;
		},
	});
}

/** `bytes=a-b`, `bytes=a-` or `bytes=-n` against `size`; null when not satisfiable/unparseable. */
export function parseRange(
	header: string,
	size: number,
): { start: number; end: number } | "unsatisfiable" | null {
	const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
	if (!match || (match[1] === "" && match[2] === "")) return null;
	let start: number;
	let end: number;
	if (match[1] === "") {
		const suffix = Number(match[2]);
		if (suffix === 0) return "unsatisfiable";
		start = Math.max(size - suffix, 0);
		end = size - 1;
	} else {
		start = Number(match[1]);
		end = match[2] === "" ? size - 1 : Math.min(Number(match[2]), size - 1);
	}
	if (start >= size || start > end) return "unsatisfiable";
	return { start, end };
}

/** The stream response for an uploaded asset (REST `Accept: application/octet-stream` and the web download). */
export function assetResponse(
	repo: RepoKey,
	asset: ReleaseAssetRow,
	request: Request,
	options: { isPublic: boolean; draft: boolean },
): Response {
	const headers: Record<string, string> = {
		"Content-Type": "application/octet-stream",
		"Content-Disposition": `attachment; filename="${asset.name.replace(/[^A-Za-z0-9._-]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(asset.name)}`,
		"X-Content-Type-Options": "nosniff",
		"Accept-Ranges": "bytes",
		// A draft is for writers: never shared-cacheable, even in a public repo.
		"Cache-Control": options.draft
			? "private, no-store"
			: options.isPublic
				? "public, max-age=0, s-maxage=60, stale-while-revalidate=300"
				: "private, max-age=60",
	};
	const rangeHeader = request.headers.get("range");
	const range = rangeHeader ? parseRange(rangeHeader, asset.size) : null;
	if (range === "unsatisfiable") {
		return new Response(null, {
			status: 416,
			headers: { ...headers, "Content-Range": `bytes */${asset.size}` },
		});
	}
	const head = request.method === "HEAD";
	const key = keyOf(repo, asset.id);
	if (!head && (!range || range.start === 0)) {
		// A download is counted once, when the file is read from its start.
		incrementDownloadCount(asset.id).catch((error: unknown) =>
			logError("release", "counting a download failed", error),
		);
	}
	if (range) {
		return new Response(head ? null : byteStream(key, range.start, range.end), {
			status: 206,
			headers: {
				...headers,
				"Content-Length": String(range.end - range.start + 1),
				"Content-Range": `bytes ${range.start}-${range.end}/${asset.size}`,
			},
		});
	}
	return new Response(head ? null : byteStream(key, 0, asset.size - 1), {
		headers: { ...headers, "Content-Length": String(asset.size) },
	});
}

/**
 * `GET /{owner}/{repo}/releases/download/{tag}/{name}`: 404 for anything
 * unreadable (a private repository answers like a missing one) and for the
 * assets of a draft unless the caller can write.
 */
export async function serveReleaseDownload(
	request: Request,
	owner: string,
	name: string,
	tag: string,
	assetName: string,
): Promise<Response> {
	try {
		const repository = await findRepositoryByName(owner, name);
		if (!repository) return downloadNotFound();
		const downloader = await resolveDownloader(request);
		if ("response" in downloader) return downloader.response;
		const access = await getAccessForRepository(repository, downloader.userId);
		if (!access.canRead) return downloadNotFound();
		const release =
			(await findReleaseByTag(repository.id, tag)) ??
			(access.canWrite
				? await findDraftReleaseByTag(repository.id, tag)
				: null);
		const asset = release?.assets.find((value) => value.name === assetName);
		if (!asset) return downloadNotFound();
		return assetResponse(repository, asset, request, {
			isPublic: repository.visibility === "public",
			draft: release?.draft ?? false,
		});
	} catch (error) {
		logError("release", `GET ${owner}/${name} release download failed`, error);
		return new Response("Internal error", { status: 500 });
	}
}
