import { afterEach, describe, expect, it, vi } from "vitest";
import {
	isPerfLogEnabled,
	PERF_LOG_STORAGE_KEY,
	setPerfLogEnabled,
} from "../perf-log";

describe("browser perf-log switch", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
		window.localStorage.clear();
	});

	it.each([
		["dev", true],
		["production", false],
	])("is off in %s until the storage key is set", (_mode, dev) => {
		vi.stubEnv("DEV", dev);
		expect(isPerfLogEnabled()).toBe(false);
		setPerfLogEnabled(true);
		expect(window.localStorage.getItem(PERF_LOG_STORAGE_KEY)).toBe("1");
		expect(isPerfLogEnabled()).toBe(true);
		setPerfLogEnabled(false);
		expect(isPerfLogEnabled()).toBe(false);
	});
});
