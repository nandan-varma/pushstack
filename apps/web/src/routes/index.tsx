import { createFileRoute, Link, redirect } from "@tanstack/react-router";
import { ArrowRight } from "lucide-react";
import { buttonVariants } from "@/components/ui/button";
import { authSessionQueryOptions } from "@/lib/query-options";
import {
	HOME_CANONICAL,
	HOME_DESCRIPTION,
	HOME_STRUCTURED_DATA,
	HOME_TITLE,
	OG_IMAGE,
} from "@/lib/seo";
import { SITE_URL } from "@/lib/site";
import { getSiteStats } from "@/server/site-stats";

const HOST = new URL(SITE_URL).host;

export const Route = createFileRoute("/")({
	head: () => ({
		meta: [
			{ title: HOME_TITLE },
			{ name: "description", content: HOME_DESCRIPTION },
			{ property: "og:type", content: "website" },
			{ property: "og:title", content: HOME_TITLE },
			{ property: "og:description", content: HOME_DESCRIPTION },
			{ property: "og:url", content: HOME_CANONICAL },
			{ property: "og:image", content: OG_IMAGE },
			{ name: "twitter:card", content: "summary_large_image" },
			{ name: "twitter:title", content: HOME_TITLE },
			{ name: "twitter:description", content: HOME_DESCRIPTION },
			{ name: "twitter:image", content: OG_IMAGE },
			{ "script:ld+json": HOME_STRUCTURED_DATA },
		],
		links: [{ rel: "canonical", href: HOME_CANONICAL }],
	}),
	beforeLoad: async ({ context: { queryClient } }) => {
		// Signed in, `/` is the dashboard, as on GitHub.
		const session = await queryClient.ensureQueryData(
			authSessionQueryOptions(),
		);
		if (session?.user) throw redirect({ to: "/dashboard" });
	},
	loader: () => getSiteStats(),
	component: LandingPage,
});

const MOVE_STEPS = [
	{
		label: "Sign in the GitHub CLI",
		command: `gh auth login --hostname ${HOST}`,
	},
	{
		label: "Create the repository",
		command: `GH_HOST=${HOST} gh repo create my-app --private`,
	},
	{
		label: "Push everything: branches, tags, history",
		command: `git push --mirror https://${HOST}/you/my-app.git`,
	},
] as const;

function LandingPage() {
	const { restOperations } = Route.useLoaderData();
	return (
		<section className="relative isolate overflow-hidden">
			<div className="pointer-events-none absolute inset-0 -z-10 bg-[radial-gradient(ellipse_60%_55%_at_80%_0%,var(--bjork-accent-soft),transparent)]" />
			<div className="mx-auto grid min-h-[calc(100dvh-4rem)] max-w-[1200px] grid-cols-1 content-center gap-12 px-4 py-14 sm:px-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)] lg:items-center">
				<div className="min-w-0">
					<p className="font-mono text-[11px] font-medium tracking-[0.14em] text-bjork-accent uppercase">
						Works with stock gh
					</p>
					<h1 className="mt-4 text-[2.75rem] leading-[1.05] font-semibold tracking-[-0.045em] text-balance text-bjork-text sm:text-6xl">
						Your GitHub workflow, at a new address.
					</h1>
					<p className="mt-5 max-w-xl text-lg leading-8 text-pretty text-bjork-text-muted">
						PushStack is a code forge that follows GitHub: repositories, issues,
						pull requests, and the REST and GraphQL APIs the GitHub CLI uses.
						Your scripts and <code>gh</code> keep working; only the hostname
						changes.
					</p>
					<div className="mt-8 flex flex-wrap gap-3">
						<Link to="/signup" className={buttonVariants({ size: "lg" })}>
							Create your account
							<ArrowRight aria-hidden="true" />
						</Link>
						<Link
							to="/login"
							className={buttonVariants({ variant: "outline", size: "lg" })}
						>
							Sign in or continue with GitHub
						</Link>
					</div>
					<p className="mt-6 text-sm text-bjork-text-soft">
						{restOperations} REST operations checked against GitHub's API.{" "}
						<Link
							to="/about"
							className="font-medium text-bjork-text-muted hover:text-bjork-text hover:underline"
						>
							About PushStack
						</Link>{" "}
						·{" "}
						<a
							href="https://docs.git.nandan.fyi/docs"
							className="font-medium text-bjork-text-muted hover:text-bjork-text hover:underline"
						>
							Docs
						</a>{" "}
						·{" "}
						<a
							href="https://www.nandan.fyi/projects/pushstack"
							className="font-medium text-bjork-text-muted hover:text-bjork-text hover:underline"
						>
							Portfolio
						</a>
					</p>
				</div>
				<figure
					aria-labelledby="move-heading"
					className="min-w-0 overflow-hidden rounded-[20px] border border-bjork-border bg-bjork-field-inset shadow-(--bjork-shadow-inset)"
				>
					<figcaption
						id="move-heading"
						className="border-b border-bjork-border-muted px-5 py-3 text-sm font-medium text-bjork-text"
					>
						Move a repository in three commands
					</figcaption>
					<ol className="divide-y divide-bjork-border-muted">
						{MOVE_STEPS.map((step, index) => (
							<li key={step.command} className="px-5 py-4">
								<p className="text-xs text-bjork-text-soft">
									<span className="font-mono text-bjork-accent">
										{index + 1}.
									</span>{" "}
									{step.label}
								</p>
								<pre className="mt-1.5 overflow-x-auto font-mono text-[13px] leading-6 whitespace-pre text-bjork-text-strong">
									{step.command}
								</pre>
							</li>
						))}
					</ol>
				</figure>
			</div>
		</section>
	);
}
