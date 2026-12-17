/**
 * @vitest-environment node
 *
 * The after-response seam: inline where no request context exists (dev and
 * tests), handed to the Workers runtime's waitUntil when one does.
 */
import { afterEach, describe, expect, it } from "vitest";
import { setWaitUntilHandler } from "../../test/cloudflare-workers";
import { afterResponse } from "../after-response";

afterEach(() => setWaitUntilHandler(null));

describe("afterResponse", () => {
	it("awaits inline without a request context", async () => {
		let finished = false;
		await afterResponse(async () => {
			await Promise.resolve();
			finished = true;
		});
		expect(finished).toBe(true);
	});

	it("hands the task to waitUntil when the runtime provides one", async () => {
		const registered: Promise<unknown>[] = [];
		setWaitUntilHandler((task) => {
			registered.push(task);
		});
		let release = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let finished = false;
		await afterResponse(async () => {
			await gate;
			finished = true;
		});
		expect(finished).toBe(false);
		expect(registered).toHaveLength(1);
		release();
		await registered[0];
		expect(finished).toBe(true);
	});
});
