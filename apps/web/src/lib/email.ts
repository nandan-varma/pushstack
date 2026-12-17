import { Resend } from "resend";

/**
 * Sends a transactional email through Resend. The explicit EMAIL_MODE text
 * binding chooses the behavior: "send" requires RESEND_API_KEY, "log" prints
 * the message's links to the server log (local/staging). Anything else is a
 * configuration error, never a silent fallback.
 */
export async function sendEmail({
	to,
	subject,
	html,
}: {
	to: string;
	subject: string;
	html: string;
}) {
	const mode = process.env.EMAIL_MODE;
	if (mode === "log") {
		const links = [...html.matchAll(/href="([^"]+)"/g)].map((m) =>
			m[1].replaceAll("&amp;", "&"),
		);
		console.info(
			`[email] to=${to} subject=${JSON.stringify(subject)}\n${links.map((l) => `  ${l}`).join("\n")}`,
		);
		return;
	}
	if (mode === "send") {
		const apiKey = process.env.RESEND_API_KEY;
		if (!apiKey) {
			throw new Error("EMAIL_MODE=send requires RESEND_API_KEY");
		}
		const resend = new Resend(apiKey);
		const { error } = await resend.emails.send({
			from: process.env.RESEND_EMAIL_FROM ?? "pushstack@nandanvarma.com",
			to,
			subject,
			html,
		});
		if (error) throw new Error(`Failed to send email: ${error.message}`);
		return;
	}
	throw new Error(
		`EMAIL_MODE must be "send" or "log", got ${mode === undefined ? "unset" : JSON.stringify(mode)}`,
	);
}
