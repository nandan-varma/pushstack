import { describe, expect, it } from "vitest";
import { diff3Merge } from "../src/diff3.js";

const lines = (text: string) => (text === "" ? [] : text.split(" "));

describe("diff3Merge", () => {
	it("takes each side's edit to separate regions", () => {
		const { result, conflict } = diff3Merge(
			lines("a b c d e"),
			lines("A b c d e"),
			lines("a b c d E"),
		);
		expect(conflict).toBe(false);
		expect(result).toEqual(lines("A b c d E"));
	});

	it("merges the same edit made on both sides", () => {
		const { result, conflict } = diff3Merge(
			lines("a b c"),
			lines("a X c"),
			lines("a X c"),
		);
		expect(conflict).toBe(false);
		expect(result).toEqual(lines("a X c"));
	});

	it("conflicts on different edits to the same lines", () => {
		const { conflict } = diff3Merge(
			lines("a b c"),
			lines("a X c"),
			lines("a Y c"),
		);
		expect(conflict).toBe(true);
	});

	it("conflicts on edits to adjacent lines, as git does", () => {
		const { conflict } = diff3Merge(
			lines("a b c d"),
			lines("a X c d"),
			lines("a b Y d"),
		);
		expect(conflict).toBe(true);
	});

	it("merges a large file of repeated lines in time linear in the edit", () => {
		const base = Array.from({ length: 20_000 }, (_, i) =>
			i % 3 === 0 ? "  }" : i % 3 === 1 ? "  resolution: {}" : `  pkg${i}:`,
		);
		const ours = base.filter((_, i) => i % 7 !== 0);
		const theirs = [...base];
		theirs[10_001] = "  pkg-new:";
		const started = performance.now();
		const { result, conflict } = diff3Merge(base, ours, theirs);
		expect(performance.now() - started).toBeLessThan(2_000);
		expect(conflict).toBe(false);
		expect(result.length).toBe(ours.length);
		expect(result).toContain("  pkg-new:");
	});
});
