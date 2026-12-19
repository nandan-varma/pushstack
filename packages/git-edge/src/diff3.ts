/**
 * Line-level three-way merge (diff3) over Myers diffs.
 *
 * Each side is diffed against the base, and the hunks are walked in base
 * order. Hunks from both sides that overlap or touch the same base lines form
 * one region: identical edits merge, different ones conflict, as git and GNU
 * diff3 treat adjacent changes. Myers runs in O((N + M) D), so a large file
 * with many repeated lines (a lockfile) costs time in the size of the edit,
 * where an LCS over equal lines grows with their square.
 */
import { diffArrays } from "diff";

interface Hunk {
	side: "ours" | "theirs";
	/** The base lines `[baseStart, baseEnd)` this hunk replaces. */
	baseStart: number;
	baseEnd: number;
	lines: string[];
}

/**
 * The lines `base` and `side` keep in common, as index pairs in order. As
 * git's xdiff does, a line only one of them contains can't be matched, so it
 * is left out before the diff runs: Myers then costs the edit among shared
 * lines, not the whole rewrite. Lines are compared as interned numbers.
 */
function matchedLines(
	base: readonly string[],
	side: readonly string[],
): Array<[number, number]> {
	const ids = new Map<string, number>();
	const idOf = (line: string) => {
		let id = ids.get(line);
		if (id === undefined) {
			id = ids.size;
			ids.set(line, id);
		}
		return id;
	};
	const baseIds = base.map(idOf);
	const inBase = new Set(baseIds);
	const sideIds = side.map(idOf);
	const inSide = new Set(sideIds);
	const keptBase: number[] = [];
	for (let i = 0; i < baseIds.length; i++) {
		if (inSide.has(baseIds[i] as number)) keptBase.push(i);
	}
	const keptSide: number[] = [];
	for (let j = 0; j < sideIds.length; j++) {
		if (inBase.has(sideIds[j] as number)) keptSide.push(j);
	}
	const matches: Array<[number, number]> = [];
	let i = 0;
	let j = 0;
	for (const part of diffArrays(
		keptBase.map((index) => baseIds[index] as number),
		keptSide.map((index) => sideIds[index] as number),
	)) {
		const count = part.count ?? part.value.length;
		if (part.added) j += count;
		else if (part.removed) i += count;
		else {
			for (let k = 0; k < count; k++) {
				matches.push([keptBase[i + k] as number, keptSide[j + k] as number]);
			}
			i += count;
			j += count;
		}
	}
	return matches;
}

function hunksOf(
	base: readonly string[],
	side: readonly string[],
	name: Hunk["side"],
): Hunk[] {
	const hunks: Hunk[] = [];
	let baseAt = 0;
	let sideAt = 0;
	const gap = (baseEnd: number, sideEnd: number) => {
		if (baseEnd > baseAt || sideEnd > sideAt) {
			hunks.push({
				side: name,
				baseStart: baseAt,
				baseEnd,
				lines: side.slice(sideAt, sideEnd),
			});
		}
	};
	for (const [b, s] of matchedLines(base, side)) {
		gap(b, s);
		baseAt = b + 1;
		sideAt = s + 1;
	}
	gap(base.length, side.length);
	return hunks;
}

/** One side's text for base lines `[start, end)`, with its hunks applied. */
function sideText(
	base: readonly string[],
	start: number,
	end: number,
	hunks: readonly Hunk[],
): string[] {
	const out: string[] = [];
	let at = start;
	for (const hunk of hunks) {
		out.push(...base.slice(at, hunk.baseStart), ...hunk.lines);
		at = hunk.baseEnd;
	}
	out.push(...base.slice(at, end));
	return out;
}

const sameLines = (a: readonly string[], b: readonly string[]) =>
	a.length === b.length && a.every((line, i) => line === b[i]);

export function diff3Merge(
	base: readonly string[],
	ours: readonly string[],
	theirs: readonly string[],
): { result: string[]; conflict: boolean } {
	const hunks = [
		...hunksOf(base, ours, "ours"),
		...hunksOf(base, theirs, "theirs"),
	].sort((a, b) => a.baseStart - b.baseStart || a.baseEnd - b.baseEnd);
	const result: string[] = [];
	let conflict = false;
	let at = 0;
	let i = 0;
	while (i < hunks.length) {
		const first = hunks[i] as Hunk;
		const region = [first];
		let end = first.baseEnd;
		i++;
		for (; i < hunks.length; i++) {
			const next = hunks[i] as Hunk;
			if (next.baseStart > end) break;
			region.push(next);
			end = Math.max(end, next.baseEnd);
		}
		const start = first.baseStart;
		result.push(...base.slice(at, start));
		at = end;
		const mine = region.filter((hunk) => hunk.side === "ours");
		const yours = region.filter((hunk) => hunk.side === "theirs");
		const oursText = sideText(base, start, end, mine);
		if (yours.length === 0) {
			result.push(...oursText);
			continue;
		}
		const theirsText = sideText(base, start, end, yours);
		if (mine.length === 0 || sameLines(oursText, theirsText)) {
			result.push(...theirsText);
			continue;
		}
		conflict = true;
		result.push(
			"<<<<<<< ours",
			...oursText,
			"=======",
			...theirsText,
			">>>>>>> theirs",
		);
	}
	result.push(...base.slice(at));
	return { result, conflict };
}
