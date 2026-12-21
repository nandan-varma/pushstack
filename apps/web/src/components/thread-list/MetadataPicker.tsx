import { Settings2 } from "lucide-react";
import { type ReactNode, useState } from "react";
import { Button } from "@/components/ui/button";
import {
	DropdownMenu,
	DropdownMenuCheckboxItem,
	DropdownMenuContent,
	DropdownMenuLabel,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

export interface MetadataOption {
	value: string;
	label: ReactNode;
}

/**
 * A sidebar picker on a form that creates a thread (GitHub's Labels and
 * Assignees on "New issue"): choices stay local and are submitted as the
 * comma-separated form field `field`.
 */
export function MetadataPicker({
	title,
	field,
	options,
	defaultSelected,
	empty,
	max,
}: {
	title: string;
	field: string;
	options: MetadataOption[];
	defaultSelected: string[];
	/** Shown when nothing is selected. */
	empty: ReactNode;
	/** At most this many may be chosen. */
	max?: number;
}) {
	const [selected, setSelected] = useState(() => new Set(defaultSelected));
	const toggle = (value: string) =>
		setSelected((current) => {
			const next = new Set(current);
			if (!next.delete(value)) next.add(value);
			return next;
		});
	const chosen = options.filter((option) => selected.has(option.value));
	return (
		<div className="space-y-2 border-b border-bjork-border-muted pb-4">
			<div className="flex items-center justify-between">
				<h3 className="text-xs font-semibold text-bjork-text-muted">{title}</h3>
				<DropdownMenu>
					<DropdownMenuTrigger asChild>
						<Button
							size="icon-xs"
							variant="ghost"
							aria-label={`Edit ${title.toLowerCase()}`}
						>
							<Settings2 />
						</Button>
					</DropdownMenuTrigger>
					<DropdownMenuContent align="end" className="w-64">
						<DropdownMenuLabel>{title}</DropdownMenuLabel>
						<DropdownMenuSeparator />
						{options.length === 0 ? (
							<p className="px-2 py-1.5 text-sm text-bjork-text-soft">
								{empty}
							</p>
						) : (
							options.map((option) => (
								<DropdownMenuCheckboxItem
									key={option.value}
									checked={selected.has(option.value)}
									disabled={
										max !== undefined &&
										!selected.has(option.value) &&
										selected.size >= max
									}
									onSelect={(event) => {
										event.preventDefault();
										toggle(option.value);
									}}
								>
									{option.label}
								</DropdownMenuCheckboxItem>
							))
						)}
					</DropdownMenuContent>
				</DropdownMenu>
			</div>
			{chosen.length > 0 ? (
				<ul className="flex flex-wrap gap-1.5">
					{chosen.map((option) => (
						<li key={option.value}>{option.label}</li>
					))}
				</ul>
			) : (
				<p className="text-sm text-bjork-text-soft">{empty}</p>
			)}
			<input type="hidden" name={field} value={[...selected].join(",")} />
		</div>
	);
}
