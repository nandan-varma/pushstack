import handler, { createServerEntry } from "@tanstack/react-start/server-entry";

export default createServerEntry({
	async fetch(request) {
		const response = await handler.fetch(request);
		const headers = new Headers(response.headers);
		headers.set("X-Robots-Tag", "noindex, nofollow, noarchive");
		return new Response(response.body, {
			status: response.status,
			statusText: response.statusText,
			headers,
		});
	},
});
