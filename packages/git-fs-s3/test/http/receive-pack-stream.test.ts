import { randomBytes } from "node:crypto";
import git from "isomorphic-git";
import { describe, expect, it, vi } from "vitest";
import { concat } from "../../src/edge-utils.js";
import { FLUSH, pktLine } from "../../src/http/pkt-line.js";
import {
	applyReceivePack,
	readReceivePackCommands,
	receivePackResponse,
} from "../../src/http/receive-pack.js";
import { createGitFs, MemoryObjectStore } from "../../src/index.js";
import type { Repo } from "../../src/ops/types.js";
import { bytesOf } from "../support/body.js";
import { gitCommit, scratchGit } from "../support/git-cli.js";

const zero = "0".repeat(40);
const refName = "refs/heads/main";
const caps = ["report-status", "side-band-64k"];

function chunks(...parts: Uint8Array<ArrayBuffer>[]) {
	let read = 0;
	return {
		stream: new ReadableStream<Uint8Array<ArrayBuffer>>(
			{
				pull(controller) {
					const part = parts[read++];
					if (part) controller.enqueue(part);
					else controller.close();
				},
			},
			{ highWaterMark: 0 },
		),
		pulls: () => read,
	};
}

function packet(old: string, next: string) {
	return pktLine(`${old} ${next} ${refName}\0${caps.join(" ")}\n`);
}

describe("readReceivePackCommands", () => {
	it("reads tiny command chunks and preserves pack bytes in the flush chunk", async () => {
		const first = packet(zero, "a".repeat(40));
		const second = pktLine(`${"b".repeat(40)} ${zero} refs/heads/remove\n`);
		const tail = new TextEncoder().encode("PACK payload");
		const request = chunks(
			...Array.from(concat(first, second, FLUSH.subarray(0, 3)), (byte) =>
				Uint8Array.of(byte),
			),
			concat(FLUSH.subarray(3), tail.subarray(0, 3)),
			tail.subarray(3),
		);
		const parsed = await readReceivePackCommands(request.stream);
		expect(parsed.capabilities).toEqual(caps);
		expect(parsed.refUpdates).toEqual([
			{ oldOid: zero, newOid: "a".repeat(40), refName },
			{ oldOid: "b".repeat(40), newOid: zero, refName: "refs/heads/remove" },
		]);
		if (!parsed.pack) throw new Error("expected pack");
		expect(await bytesOf(parsed.pack)).toEqual(tail);
	});

	it("returns no pack for a deletion-only request", async () => {
		const parsed = await readReceivePackCommands(
			chunks(packet("a".repeat(40), zero), FLUSH).stream,
		);
		expect(parsed.refUpdates).toEqual([
			{ oldOid: "a".repeat(40), newOid: zero, refName },
		]);
		expect(parsed.pack).toBeNull();
	});

	it("rejects commands exceeding the byte limit independently of the pack", async () => {
		const first = packet(zero, "a".repeat(40));
		await expect(
			readReceivePackCommands(
				chunks(
					first,
					pktLine(`${zero} ${"b".repeat(40)} refs/heads/other\n`),
					FLUSH,
				).stream,
				{ maxCommandBytes: first.length },
			),
		).rejects.toThrow("receive-pack commands are too large");
	});

	it("drains the rest of the request after the pack is cancelled", async () => {
		const source = chunks(
			concat(packet(zero, "a".repeat(40)), FLUSH, Uint8Array.of(1)),
			Uint8Array.of(2),
			Uint8Array.of(3),
			Uint8Array.of(4),
		);
		const parsed = await readReceivePackCommands(source.stream);
		const pack = parsed.pack?.getReader();
		expect(await pack?.read()).toMatchObject({
			value: Uint8Array.of(1),
			done: false,
		});
		expect(await pack?.read()).toMatchObject({
			value: Uint8Array.of(2),
			done: false,
		});
		await pack?.cancel();
		expect(source.pulls()).toBeLessThan(5);
		await parsed.drain?.(10);
		expect(source.pulls()).toBe(5);
	});
});

async function server() {
	const store = new MemoryObjectStore();
	const repo: Repo = { fs: createGitFs(store), gitdir: "git", cache: {} };
	await git.init({
		...repo,
		dir: repo.gitdir,
		bare: true,
		defaultBranch: "main",
	});
	const keys = async () =>
		(await store.list("git/")).objects.map(({ key }) => key).sort();
	return { repo, keys };
}

function push(pack: Uint8Array<ArrayBuffer>, oldOid: string, newOid: string) {
	return {
		refUpdates: [{ oldOid, newOid, refName }],
		pack: chunks(pack.subarray(0, 17), pack.subarray(17)).stream,
		drain: vi.fn(async () => {}),
	};
}

describe("applyReceivePack streaming limits and thin packs", () => {
	it.each([
		["maxPackBytes", 64, "push exceeds"],
		["maxObjects", 2, "more than 2 objects"],
		["maxObjectBytes", 512, "contains an object over"],
		["maxInflatedBytes", 4096, "expands to more than"],
	] as const)(
		"rejects %s before updating refs or leaving pack keys",
		async (name, limit, message) => {
			const { git: cli } = scratchGit();
			const { commit } = gitCommit(cli, randomBytes(4096));
			const pack = new Uint8Array(
				cli(["pack-objects", "--stdout", "--revs"], `${commit}\n`),
			);
			const { repo, keys } = await server();
			const before = await keys();
			const input = push(pack, zero, commit);
			const result = await applyReceivePack(repo, input, {
				defaultBranch: "main",
				limits: { [name]: limit },
			});
			expect(result.results).toEqual([
				{ refName, ok: false, reason: "push too large" },
			]);
			expect(result.unpackError).toContain(message);
			expect(result.messages).toEqual([`error: ${result.unpackError}`]);
			expect(input.drain).toHaveBeenCalledTimes(1);
			expect(await keys()).toEqual(before);

			const { body } = receivePackResponse(result.results, {
				capabilities: caps,
				unpackError: result.unpackError,
				messages: result.messages,
			});
			const firstLength = Number.parseInt(
				new TextDecoder().decode(body.subarray(0, 4)),
				16,
			);
			expect(body[4]).toBe(2);
			expect(new TextDecoder().decode(body.subarray(5, firstLength))).toBe(
				`error: ${result.unpackError}\n`,
			);
			expect(body[firstLength + 4]).toBe(1);
			expect(
				new TextDecoder().decode(body.subarray(firstLength + 5)),
			).toContain(`unpack ${result.unpackError}\n`);
		},
	);

	it.each(["maxRepoBytes", "maxRepoObjects"] as const)(
		"keeps the first push intact when the second would exceed %s",
		async (name) => {
			const { git: cli } = scratchGit();
			const first = gitCommit(cli, randomBytes(1024));
			const second = gitCommit(cli, randomBytes(1024), first.commit);
			const base = new Uint8Array(
				cli(["pack-objects", "--stdout", "--revs"], `${first.commit}\n`),
			);
			const next = new Uint8Array(
				cli(
					["pack-objects", "--stdout", "--revs"],
					`${second.commit}\n^${first.commit}\n`,
				),
			);
			const { repo, keys } = await server();
			const options = {
				defaultBranch: "main",
				limits: { [name]: name === "maxRepoBytes" ? base.length : 3 },
			};
			const accepted = await applyReceivePack(
				repo,
				push(base, zero, first.commit),
				options,
			);
			expect(accepted.results).toEqual([{ refName, ok: true }]);
			const before = await keys();
			const rejected = await applyReceivePack(
				repo,
				push(next, first.commit, second.commit),
				options,
			);
			expect(rejected.results).toEqual([
				{ refName, ok: false, reason: "repository too large" },
			]);
			expect(rejected.unpackError).toContain("repository would exceed");
			expect(rejected.messages).toEqual([`error: ${rejected.unpackError}`]);
			expect(await keys()).toEqual(before);
			expect(await git.resolveRef({ ...repo, ref: refName })).toBe(
				first.commit,
			);
		},
	);

	it("accepts a real Git thin pack against an earlier streamed push", async () => {
		const { git: cli } = scratchGit();
		const original = randomBytes(64 * 1024);
		const first = gitCommit(cli, original);
		const edited = Buffer.from(original);
		edited.fill(0x42, 8190, 8220);
		const second = gitCommit(cli, edited, first.commit);
		const base = new Uint8Array(
			cli(["pack-objects", "--stdout", "--revs"], `${first.commit}\n`),
		);
		const thin = new Uint8Array(
			cli(
				["pack-objects", "--stdout", "--thin", "--revs"],
				`${second.commit}\n^${first.commit}\n`,
			),
		);
		expect(thin.length).toBeLessThan(1024);
		const { repo } = await server();
		const options = { defaultBranch: "main" };
		const accepted = await applyReceivePack(
			repo,
			push(base, zero, first.commit),
			options,
		);
		expect(accepted.results).toEqual([{ refName, ok: true }]);
		const result = await applyReceivePack(
			repo,
			push(thin, first.commit, second.commit),
			options,
		);
		expect(result.results).toEqual([{ refName, ok: true }]);
		expect(await git.resolveRef({ ...repo, ref: refName })).toBe(second.commit);
		const { blob } = await git.readBlob({
			...repo,
			oid: second.commit,
			filepath: "file",
		});
		expect(Buffer.from(blob)).toEqual(edited);
	});
});
