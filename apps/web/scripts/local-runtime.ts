import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";

// Application stores import Vite raw-text templates; the offline setup process
// reads those same files without starting a second Vite server.
export function registerLocalRuntime() {
	return registerHooks({
		resolve(specifier, context, nextResolve) {
			if (specifier === "cloudflare:workers") {
				return {
					url: new URL("../src/test/cloudflare-workers.ts", import.meta.url)
						.href,
					shortCircuit: true,
				};
			}
			return nextResolve(specifier, context);
		},
		load(url, context, nextLoad) {
			if (url.startsWith("file:") && new URL(url).search === "?raw") {
				return {
					format: "module",
					shortCircuit: true,
					source: `export default ${JSON.stringify(readFileSync(fileURLToPath(url), "utf8"))}`,
				};
			}
			return nextLoad(url, context);
		},
	});
}
