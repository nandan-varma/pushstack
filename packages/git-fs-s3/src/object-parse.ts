/**
 * Parsing the three object types the object graph is made of, straight from
 * their content bytes: only what a walk needs (children), never the message or
 * identity fields, and never throwing on a name git would reject (that is
 * fsck's job, `http/fsck.ts`).
 */
import { toHex } from "./edge-utils.js";
import { OID_BYTES } from "./pack-entry.js";

export interface TreeEntry {
	/** Octal mode as stored: `100644`, `40000`, `160000`, … */
	mode: string;
	path: string;
	oid: string;
}

const decoder = new TextDecoder();

export function parseTree(content: Uint8Array): TreeEntry[] {
	const entries: TreeEntry[] = [];
	let pos = 0;
	while (pos < content.length) {
		const space = content.indexOf(0x20, pos);
		const nul = space < 0 ? -1 : content.indexOf(0, space + 1);
		if (space < 0 || nul < 0 || nul + 1 + OID_BYTES > content.length) {
			throw new Error("malformed tree object");
		}
		entries.push({
			mode: decoder.decode(content.subarray(pos, space)),
			path: decoder.decode(content.subarray(space + 1, nul)),
			oid: toHex(content.subarray(nul + 1, nul + 1 + OID_BYTES)),
		});
		pos = nul + 1 + OID_BYTES;
	}
	return entries;
}

const OID_HEX = /^[0-9a-f]{40}$/;

/** The header lines of a commit or tag (up to the first blank line). */
function headerLines(content: Uint8Array): string[] {
	const end =
		content.indexOf(0x0a, 0) < 0 ? content.length : headerEnd(content);
	return decoder.decode(content.subarray(0, end)).split("\n");
}

function headerEnd(content: Uint8Array): number {
	for (let i = 0; i + 1 < content.length; i++) {
		if (content[i] === 0x0a && content[i + 1] === 0x0a) return i;
	}
	return content.length;
}

/** A commit's tree and parents. */
export function parseCommitLinks(content: Uint8Array): {
	tree: string;
	parents: string[];
} {
	let tree: string | undefined;
	const parents: string[] = [];
	for (const line of headerLines(content)) {
		if (line.startsWith("tree ")) tree = line.slice(5).trim();
		else if (line.startsWith("parent ")) parents.push(line.slice(7).trim());
	}
	if (!tree || !OID_HEX.test(tree) || parents.some((p) => !OID_HEX.test(p))) {
		throw new Error("malformed commit object");
	}
	return { tree, parents };
}

/** The object an annotated tag points at. */
export function parseTagTarget(content: Uint8Array): string {
	for (const line of headerLines(content)) {
		if (line.startsWith("object ")) {
			const oid = line.slice(7).trim();
			if (OID_HEX.test(oid)) return oid;
		}
	}
	throw new Error("malformed tag object");
}
