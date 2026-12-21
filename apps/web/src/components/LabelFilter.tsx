import { useQuery } from "@tanstack/react-query";
import { Tag } from "lucide-react";
import { useState } from "react";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import { repositoryLabelsQueryOptions } from "@/lib/query-options";

const ALL = "__all__";

/**
 * GitHub's Labels filter: always shown, and the label list loads when the
 * menu is about to open (hover or focus), not with every list page.
 */
export function LabelFilter({
	repoId,
	value,
	onChange,
}: {
	repoId: number | undefined;
	value: string | undefined;
	onChange: (label: string | undefined) => void;
}) {
	const [wanted, setWanted] = useState(false);
	const want = () => setWanted(true);
	const { data, isError } = useQuery({
		...repositoryLabelsQueryOptions(repoId ?? 0),
		enabled: repoId !== undefined && wanted,
	});
	const labels = data?.labels ?? [];
	return (
		<Select
			value={value ?? ALL}
			onValueChange={(next) => onChange(next === ALL ? undefined : next)}
			onOpenChange={(open) => {
				if (open) want();
			}}
		>
			<SelectTrigger
				className="h-8 w-auto min-w-36 shrink-0 gap-2 rounded-[10px] text-[13px]"
				aria-label="Filter by label"
				onPointerEnter={want}
				onFocus={want}
			>
				<Tag aria-hidden="true" className="size-3.5 text-bjork-text-soft" />
				<SelectValue>
					{(selected: string) => (selected === ALL ? "All labels" : selected)}
				</SelectValue>
			</SelectTrigger>
			<SelectContent>
				<SelectItem value={ALL}>All labels</SelectItem>
				{value && !labels.some((label) => label.name === value) && (
					<SelectItem value={value}>{value}</SelectItem>
				)}
				{labels.map((label) => (
					<SelectItem key={label.id} value={label.name}>
						{label.name}
					</SelectItem>
				))}
				{!data && (
					<p className="px-2 py-1.5 text-xs text-bjork-text-soft">
						{isError ? "Couldn't load labels." : "Loading labels…"}
					</p>
				)}
				{data && labels.length === 0 && (
					<p className="px-2 py-1.5 text-xs text-bjork-text-soft">
						No labels in this repository.
					</p>
				)}
			</SelectContent>
		</Select>
	);
}
