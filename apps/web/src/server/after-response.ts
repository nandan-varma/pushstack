import { waitUntil } from "cloudflare:workers";

export async function afterResponse(
	task: () => Promise<unknown>,
): Promise<void> {
	await waitUntil(task());
}
