import { Button } from "@/components/ui/button";

/** Previous/Next for the branches and tags lists; nothing when one page holds all. */
export function RefPager({
	page,
	lastPage,
	onPage,
}: {
	page: number;
	lastPage: number;
	onPage: (page: number) => void;
}) {
	if (lastPage <= 1) return null;
	return (
		<nav className="flex items-center justify-between" aria-label="Pages">
			<Button
				variant="outline"
				disabled={page <= 1}
				onClick={() => onPage(page - 1)}
			>
				Previous
			</Button>
			<span className="text-sm text-bjork-text-muted tabular-nums">
				Page {page} of {lastPage}
			</span>
			<Button
				variant="outline"
				disabled={page >= lastPage}
				onClick={() => onPage(page + 1)}
			>
				Next
			</Button>
		</nav>
	);
}
