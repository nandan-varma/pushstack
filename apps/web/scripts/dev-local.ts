// Run Vite in Node with on-disk SQLite and Git under PUSHSTACK_LOCAL_DIR.
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { migrateLocalD1 } from "../src/test/d1-db";

const localDir = path.resolve(
	process.env.PUSHSTACK_LOCAL_DIR ?? ".pushstack-local",
);
mkdirSync(localDir, { recursive: true });

// `PORT` lets several worktrees run their own local server side by side.
const port = process.env.PORT || "3000";
const env: NodeJS.ProcessEnv = {
	...process.env,
	RESEND_API_KEY: "",
	PUSHSTACK_LOCAL_DIR: localDir,
	BETTER_AUTH_URL: `http://localhost:${port}`,
	EMAIL_MODE: "log",
	RESEND_EMAIL_FROM: "pushstack@nandanvarma.com",
	BETTER_AUTH_SECRET:
		process.env.BETTER_AUTH_SECRET ||
		"pushstack-local-dev-secret-not-for-production",
};

await migrateLocalD1(localDir);

console.info(`[dev:local] data in ${localDir}`);
const vite = spawn(
	"pnpm",
	["exec", "vite", "dev", "--port", port, "--strictPort"],
	{
		env,
		stdio: "inherit",
	},
);
vite.on("exit", (code) => process.exit(code ?? 0));
for (const signal of ["SIGINT", "SIGTERM"] as const) {
	process.on(signal, () => vite.kill(signal));
}
