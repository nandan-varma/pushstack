/**
 * Work that runs after the response has been sent. Inside a Worker request it
 * is tracked with that request's database pool (closed once every queued task
 * settles and handed to the runtime's `waitUntil`). Outside a request (local
 * pglite/Node dev and tests) it is awaited inline through waitUntil.
 */
import { waitUntil } from "cloudflare:workers";
import { trackAfterResponseTask } from "../db/request-scope";

export async function afterResponse(
	task: () => Promise<unknown>,
): Promise<void> {
	const running = task();
	if (trackAfterResponseTask(running)) return;
	await waitUntil(running);
}
