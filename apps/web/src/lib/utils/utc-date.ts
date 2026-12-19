/**
 * Calendar dates in UTC. Server rendering runs in UTC and the browser in the
 * viewer's zone; formatting both in UTC keeps hydration text identical.
 */
const formatters = {
	day: new Intl.DateTimeFormat("en-US", {
		timeZone: "UTC",
		month: "short",
		day: "numeric",
		year: "numeric",
	}),
	month: new Intl.DateTimeFormat("en-US", {
		timeZone: "UTC",
		month: "long",
		year: "numeric",
	}),
};

/** "Dec 19, 2026" or "December 2026". */
export function formatUtcDate(
	date: Date | string | number,
	style: keyof typeof formatters,
): string {
	return formatters[style].format(new Date(date));
}

/** "2026-12-19": a sortable key for grouping by UTC day. */
export function utcDayKey(date: Date | string | number): string {
	return new Date(date).toISOString().slice(0, 10);
}
