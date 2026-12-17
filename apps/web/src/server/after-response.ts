/**
 * Work that runs after the response has been sent: handed to the Workers
 * runtime's `waitUntil`, which keeps the invocation alive for it. Awaiting the
 * call lets Node dev/tests (where the shim resolves with the task) finish it
 * inline; workerd's `waitUntil` returns undefined immediately.
 */
import { waitUntil } from "cloudflare:workers";

export async function afterResponse(
	task: () => Promise<unknown>,
): Promise<void> {
	await waitUntil(task());
}
