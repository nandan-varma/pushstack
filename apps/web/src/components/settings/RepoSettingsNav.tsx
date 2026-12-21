import { Link } from "@tanstack/react-router";

const PAGES = [
	{ to: "/$owner/$name/settings", label: "General" },
	{ to: "/$owner/$name/settings/branches", label: "Branches" },
	{ to: "/$owner/$name/settings/hooks", label: "Webhooks" },
] as const;

/** The repository settings pages, as GitHub's settings sidebar lists them. */
export function RepoSettingsNav({
	owner,
	name,
}: {
	owner: string;
	name: string;
}) {
	return (
		<nav aria-label="Repository settings pages">
			<ul className="flex gap-1 lg:flex-col lg:gap-0.5">
				{PAGES.map((page) => (
					<li key={page.to}>
						<Link
							to={page.to}
							params={{ owner, name }}
							activeOptions={{ exact: true }}
							activeProps={{ "aria-current": "page" }}
							className="flex h-8 items-center rounded-[9px] px-2.5 text-sm font-medium text-bjork-text-muted transition-[background-color,color] duration-150 hover:bg-bjork-surface-hover hover:text-bjork-text aria-[current=page]:bg-bjork-surface-active aria-[current=page]:text-bjork-text"
						>
							{page.label}
						</Link>
					</li>
				))}
			</ul>
		</nav>
	);
}
