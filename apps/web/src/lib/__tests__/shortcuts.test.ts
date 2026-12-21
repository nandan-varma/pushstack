import { describe, expect, it } from "vitest";
import {
	createShortcutMatcher,
	fuzzyScore,
	SEQUENCE_TIMEOUT_MS,
	SHORTCUTS,
} from "../shortcuts";

describe("createShortcutMatcher", () => {
	it("matches single keys and two-key sequences", () => {
		const match = createShortcutMatcher();
		expect(match("?", 0)?.id).toBe("help");
		expect(match("g", 10)).toBeUndefined();
		expect(match("i", 20)?.id).toBe("go-issues");
		expect(match("t", 30)?.id).toBe("file-finder");
	});

	it("drops a sequence that times out or goes nowhere", () => {
		const match = createShortcutMatcher();
		expect(match("g", 0)).toBeUndefined();
		expect(match("c", SEQUENCE_TIMEOUT_MS + 1)?.id).toBe("new-issue");
		expect(match("g", 5000)).toBeUndefined();
		expect(match("x", 5001)).toBeUndefined();
		expect(match("c", 5002)?.id).toBe("new-issue");
	});

	it("has no duplicate key sequences", () => {
		const seen = new Set(SHORTCUTS.map((s) => s.keys.join(" ")));
		expect(seen.size).toBe(SHORTCUTS.length);
	});
});

describe("fuzzyScore", () => {
	it("matches subsequences and prefers file-name hits", () => {
		expect(fuzzyScore("rdme", "README.md")).not.toBeNull();
		expect(fuzzyScore("zzz", "README.md")).toBeNull();
		const name = fuzzyScore("index", "src/index.ts") ?? 0;
		const dir = fuzzyScore("index", "index/deep/file.ts") ?? 0;
		expect(name).toBeGreaterThan(dir);
	});
});
