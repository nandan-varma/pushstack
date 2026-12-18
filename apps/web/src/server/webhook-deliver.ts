/**
 * One outbound webhook delivery: the exact bytes (signed and stored), a
 * public-only HTTPS POST, the
 * attempt record, and GitHub's single immediate retry when no response
 * arrived at all. A received status is final.
 */
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { STATUS_CODES } from "node:http";
import { isIP } from "node:net";
import ipaddr from "ipaddr.js";
import {
	MAX_WEBHOOK_DELIVERY_MS,
	MAX_WEBHOOK_PAYLOAD_BYTES,
	MAX_WEBHOOK_RESPONSE_BYTES,
	MAX_WEBHOOK_RETRY_DELAY_MS,
	MAX_WEBHOOK_STORED_PAYLOAD_BYTES,
} from "#/lib/limits";
import { openWebhookSecret } from "./webhook-secret";
import {
	recordWebhookDelivery,
	setWebhookLastResponse,
	type Webhook,
} from "./webhook-store";

export interface WebhookAddress {
	address: string;
	family: number;
}

export type WebhookResolver = (hostname: string) => Promise<WebhookAddress[]>;

export interface WebhookHttpResponse {
	statusCode: number;
	headers: Record<string, string>;
	body: string;
}

export type WebhookAttempt =
	| { response: WebhookHttpResponse }
	| { failure: string; retryable: boolean };

export interface WebhookTransportRequest {
	url: URL;
	headers: Record<string, string>;
	body: string;
	timeoutMs: number;
	maxResponseBytes: number;
}

export type WebhookTransport = (
	request: WebhookTransportRequest,
) => Promise<WebhookAttempt>;

export interface WebhookDelivery {
	hook: Webhook;
	event: string;
	action: string | null;
	payload: unknown;
	/** Exact bytes to send instead of a serialization of `payload` (a redelivery). */
	body?: string;
	redelivery?: boolean;
}

export interface WebhookDeliveryDeps {
	transport?: WebhookTransport;
	resolve?: WebhookResolver;
	sleep?: (ms: number) => Promise<void>;
}

/** The hex `X-Hub-Signature-256` value's digest over the exact body bytes. */
export function webhookSignature(
	secret: string,
	body: string | Buffer,
): string {
	return createHmac("sha256", secret).update(body).digest("hex");
}

function isGlobalUnicast(address: string): boolean {
	const parsed = ipaddr.parse(address);
	if (parsed instanceof ipaddr.IPv6 && parsed.isIPv4MappedAddress()) {
		return isGlobalUnicast(parsed.toIPv4Address().toString());
	}
	return parsed.range() === "unicast";
}

function bareHostname(url: URL): string {
	return url.hostname.replace(/^\[|\]$/g, "");
}

async function resolveTarget(
	rawUrl: string,
	resolve: WebhookResolver,
): Promise<URL> {
	const url = new URL(rawUrl);
	if (url.protocol !== "https:") {
		throw new Error("Webhook URLs must use https");
	}
	if (url.username || url.password) {
		throw new Error("Webhook URLs must not contain credentials");
	}
	const hostname = bareHostname(url);
	const literal = isIP(hostname);
	const addresses = literal
		? [{ address: hostname, family: literal }]
		: await resolve(hostname);
	if (addresses.length === 0)
		throw new Error("Webhook URL resolved to no address");
	for (const address of addresses) {
		if (!isGlobalUnicast(address.address)) {
			throw new Error("Webhook URL resolves to a non-public address");
		}
	}
	return url;
}

async function readResponseBody(
	stream: ReadableStream<Uint8Array> | null,
	maxBytes: number,
): Promise<string> {
	if (!stream) return "";
	const reader = stream.getReader();
	const bytes = new Uint8Array(maxBytes);
	let size = 0;
	try {
		while (size < maxBytes) {
			const { done, value } = await reader.read();
			if (done) break;
			const chunk = value.subarray(0, maxBytes - size);
			bytes.set(chunk, size);
			size += chunk.byteLength;
		}
		if (size === maxBytes) await reader.cancel();
	} catch {
		// Once headers arrive the status is final, even if the body times out.
	} finally {
		reader.releaseLock();
	}
	return new TextDecoder().decode(bytes.subarray(0, size));
}

const postWebhook: WebhookTransport = async (request) => {
	const signal = AbortSignal.timeout(request.timeoutMs);
	let response: Response;
	try {
		response = await fetch(request.url, {
			method: "POST",
			headers: request.headers,
			body: request.body,
			redirect: "manual",
			signal,
		});
	} catch (error) {
		return {
			failure: signal.aborted
				? "Webhook delivery timed out"
				: error instanceof Error
					? error.message
					: String(error),
			retryable: true,
		};
	}
	return {
		response: {
			statusCode: response.status,
			headers: Object.fromEntries(response.headers),
			body: await readResponseBody(response.body, request.maxResponseBytes),
		},
	};
};

const sleep = (ms: number) =>
	new Promise<void>((resolve) => setTimeout(resolve, ms));

function lastResponse(attempt: WebhookAttempt): {
	code: number | null;
	status: string;
	message: string | null;
} {
	if ("response" in attempt) {
		return {
			code: attempt.response.statusCode,
			status: STATUS_CODES[attempt.response.statusCode] ?? "Unknown",
			message: null,
		};
	}
	return { code: null, status: "failed", message: attempt.failure };
}

export async function deliverWebhook(
	delivery: WebhookDelivery,
	deps: WebhookDeliveryDeps = {},
): Promise<void> {
	const { hook } = delivery;
	const json = JSON.stringify(delivery.payload);
	const body =
		delivery.body ??
		(hook.contentType === "form"
			? `payload=${encodeURIComponent(json)}`
			: json);
	const bytes = Buffer.from(body, "utf8");
	if (bytes.byteLength > MAX_WEBHOOK_PAYLOAD_BYTES) return;

	const guid = randomUUID();
	const headers: Record<string, string> = {
		"Content-Type":
			hook.contentType === "form"
				? "application/x-www-form-urlencoded"
				: "application/json",
		"X-GitHub-Event": delivery.event,
		"X-GitHub-Delivery": guid,
		"X-GitHub-Hook-ID": String(hook.id),
		"X-GitHub-Hook-Installation-Target-ID": String(hook.repoId),
		"X-GitHub-Hook-Installation-Target-Type": "repository",
		"User-Agent": `GitHub-Hookshot/${randomBytes(4).toString("hex")}`,
	};
	if (hook.secretSealed) {
		headers["X-Hub-Signature-256"] = `sha256=${webhookSignature(
			openWebhookSecret(hook.secretSealed),
			bytes,
		)}`;
	}

	const retryDelay = MAX_WEBHOOK_RETRY_DELAY_MS;
	const wait = deps.sleep ?? sleep;
	const transport = deps.transport ?? postWebhook;
	const started = Date.now();
	let attempt: WebhookAttempt;
	try {
		const url = await resolveTarget(
			hook.url,
			deps.resolve ?? ((hostname) => dnsLookup(hostname, { all: true })),
		);
		for (let count = 1; ; count += 1) {
			attempt = await transport({
				url,
				headers,
				body,
				timeoutMs: MAX_WEBHOOK_DELIVERY_MS,
				maxResponseBytes: MAX_WEBHOOK_RESPONSE_BYTES,
			});
			if ("response" in attempt || !attempt.retryable || count === 2) {
				break;
			}
			await wait(retryDelay);
		}
	} catch (error) {
		attempt = {
			failure: error instanceof Error ? error.message : String(error),
			retryable: false,
		};
	}

	const response = "response" in attempt ? attempt.response : null;
	const failure = "response" in attempt ? null : attempt.failure;
	const status =
		response && response.statusCode >= 200 && response.statusCode < 300
			? "success"
			: "failure";
	await recordWebhookDelivery({
		webhookId: hook.id,
		guid,
		event: delivery.event,
		action: delivery.action,
		requestHeaders: headers,
		requestPayload:
			bytes.byteLength <= MAX_WEBHOOK_STORED_PAYLOAD_BYTES ? body : null,
		status,
		statusCode: response?.statusCode ?? null,
		responseHeaders: response?.headers ?? null,
		responsePayload: response?.body ?? failure,
		durationMs: Date.now() - started,
		redelivery: delivery.redelivery ?? false,
	});
	await setWebhookLastResponse(hook.id, lastResponse(attempt));
}
