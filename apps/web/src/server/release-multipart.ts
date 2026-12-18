import { env } from "cloudflare:workers";

export interface UploadedReleasePart {
	partNumber: number;
	etag: string;
}

export interface ReleaseMultipartUpload {
	uploadId: string;
	uploadPart(number: number, bytes: Uint8Array): Promise<UploadedReleasePart>;
	complete(parts: UploadedReleasePart[]): Promise<{ size: number }>;
	abort(): Promise<void>;
}

interface ReleaseMultipartBucket {
	createMultipartUpload(key: string): Promise<ReleaseMultipartUpload>;
	resumeMultipartUpload(key: string, id: string): ReleaseMultipartUpload;
}

export function releaseMultipartBucket(): ReleaseMultipartBucket {
	const bindings = env as {
		STORAGE?: ReleaseMultipartBucket;
		LOCAL_RELEASE_MULTIPART?: ReleaseMultipartBucket;
	};
	const bucket = bindings.STORAGE ?? bindings.LOCAL_RELEASE_MULTIPART;
	if (!bucket) throw new Error("STORAGE R2 binding is not configured");
	return bucket;
}
