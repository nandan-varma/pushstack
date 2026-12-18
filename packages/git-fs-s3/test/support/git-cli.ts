import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished } from "vitest";

export function scratchGit() {
	const dir = mkdtempSync(join(tmpdir(), "git-fs-s3-cli-"));
	onTestFinished(() => rmSync(dir, { recursive: true, force: true }));

	function git(args: string[], input?: string | Uint8Array): Buffer {
		const result = spawnSync("git", args, {
			cwd: dir,
			env: {
				...process.env,
				HOME: dir,
				GIT_CONFIG_GLOBAL: "/dev/null",
				GIT_CONFIG_NOSYSTEM: "1",
			},
			input,
			maxBuffer: 16 * 1024 * 1024,
		});
		if (result.status !== 0) {
			throw new Error(`git ${args[0]}: ${result.stderr?.toString()}`, {
				cause: result.error,
			});
		}
		return result.stdout;
	}

	git(["init", "--bare", "-q", "-b", "main"]);
	return { dir, git };
}

type GitCli = ReturnType<typeof scratchGit>["git"];

export function gitCommit(git: GitCli, content: Uint8Array, parent?: string) {
	const blob = git(["hash-object", "-w", "--stdin"], content).toString().trim();
	const tree = git(["mktree"], `100644 blob ${blob}\tfile\n`).toString().trim();
	const commit = git([
		"-c",
		"user.name=Git Test",
		"-c",
		"user.email=test@example.org",
		"commit-tree",
		tree,
		...(parent ? ["-p", parent] : []),
		"-m",
		parent ? "next commit" : "initial commit",
	])
		.toString()
		.trim();
	return { blob, tree, commit };
}
