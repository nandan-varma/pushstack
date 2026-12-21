/**
 * Every keyboard shortcut, in one place: the listener dispatches only these,
 * and the `?` dialog lists exactly these. Keys follow GitHub's.
 */
export type ShortcutScope = "Site" | "Repository" | "Source code" | "Lists";

export interface Shortcut {
	id: ShortcutId;
	/** One key, or a sequence pressed one after another (`g` then `c`). */
	keys: readonly string[];
	label: string;
	scope: ShortcutScope;
}

export type ShortcutId =
	| "help"
	| "search"
	| "go-code"
	| "go-issues"
	| "go-pulls"
	| "go-discussions"
	| "go-wiki"
	| "file-finder"
	| "permalink"
	| "blame"
	| "goto-line"
	| "new-issue"
	| "next-row"
	| "previous-row";

export const SHORTCUTS: readonly Shortcut[] = [
	{ id: "help", keys: ["?"], label: "Show keyboard shortcuts", scope: "Site" },
	{ id: "search", keys: ["/"], label: "Focus search", scope: "Site" },
	{ id: "search", keys: ["s"], label: "Focus search", scope: "Site" },
	{ id: "go-code", keys: ["g", "c"], label: "Go to Code", scope: "Repository" },
	{
		id: "go-issues",
		keys: ["g", "i"],
		label: "Go to Issues",
		scope: "Repository",
	},
	{
		id: "go-pulls",
		keys: ["g", "p"],
		label: "Go to Pull requests",
		scope: "Repository",
	},
	{
		id: "go-discussions",
		keys: ["g", "d"],
		label: "Go to Discussions",
		scope: "Repository",
	},
	{ id: "go-wiki", keys: ["g", "w"], label: "Go to Wiki", scope: "Repository" },
	{
		id: "file-finder",
		keys: ["t"],
		label: "Find a file",
		scope: "Source code",
	},
	{
		id: "permalink",
		keys: ["y"],
		label: "Expand the URL to its commit (permalink)",
		scope: "Source code",
	},
	{ id: "blame", keys: ["b"], label: "Open blame", scope: "Source code" },
	{
		id: "goto-line",
		keys: ["l"],
		label: "Jump to a line",
		scope: "Source code",
	},
	{ id: "new-issue", keys: ["c"], label: "Create an issue", scope: "Lists" },
	{
		id: "next-row",
		keys: ["j"],
		label: "Move to the next item",
		scope: "Lists",
	},
	{
		id: "previous-row",
		keys: ["k"],
		label: "Move to the previous item",
		scope: "Lists",
	},
];

/** A sequence must be finished within this long of its previous key. */
export const SEQUENCE_TIMEOUT_MS = 1500;

/**
 * Feeds keys one at a time and answers the shortcut they complete, if any.
 * A key that starts a sequence waits for the next; a key that continues none
 * starts over from itself.
 */
export function createShortcutMatcher(
	shortcuts: readonly Shortcut[] = SHORTCUTS,
) {
	let pending: string[] = [];
	let pendingAt = 0;
	const complete = (keys: string[]) =>
		shortcuts.find(
			(s) =>
				s.keys.length === keys.length && s.keys.every((k, i) => k === keys[i]),
		);
	const starts = (keys: string[]) =>
		shortcuts.some(
			(s) =>
				s.keys.length > keys.length && keys.every((k, i) => s.keys[i] === k),
		);
	return (key: string, now: number): Shortcut | undefined => {
		if (now - pendingAt > SEQUENCE_TIMEOUT_MS) pending = [];
		for (const candidate of [[...pending, key], [key]]) {
			const match = complete(candidate);
			if (match) {
				pending = [];
				return match;
			}
			if (starts(candidate)) {
				pending = candidate;
				pendingAt = now;
				return undefined;
			}
		}
		pending = [];
		return undefined;
	};
}

/** Typing into a field (or a rich editor) never triggers a shortcut. */
export function isTypingTarget(target: EventTarget | null): boolean {
	if (!(target instanceof HTMLElement)) return false;
	return (
		target.isContentEditable ||
		target.tagName === "INPUT" ||
		target.tagName === "TEXTAREA" ||
		target.tagName === "SELECT"
	);
}

/**
 * Subsequence match of `query` in `path`, scored so that matches in the file
 * name, at word starts and in runs rank first. Null when it doesn't match.
 */
export function fuzzyScore(query: string, path: string): number | null {
	const q = query.toLowerCase();
	const p = path.toLowerCase();
	const nameStart = p.lastIndexOf("/") + 1;
	let score = 0;
	let from = 0;
	let previous = -2;
	for (const char of q) {
		if (char === " ") continue;
		const at = p.indexOf(char, from);
		if (at === -1) return null;
		score += 1;
		if (at === previous + 1) score += 3;
		if (at >= nameStart) score += 2;
		if (at === 0 || "/-_.".includes(p[at - 1] ?? "")) score += 2;
		previous = at;
		from = at + 1;
	}
	return score - p.length / 100;
}
