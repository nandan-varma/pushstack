import { type ComponentProps, lazy, Suspense, useState } from "react";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";

const MarkdownRenderer = lazy(() => import("@/components/MarkdownRenderer"));

type MarkdownEditorProps = ComponentProps<"textarea"> & {
	/** The repository whose `#123` references and relative links the preview resolves. */
	previewRepo?: PreviewRepo;
};

export interface PreviewRepo {
	owner: string;
	name: string;
	id?: number;
}

/**
 * A Markdown textarea with GitHub's Write and Preview tabs. Works controlled
 * (`value`) or inside a form (`defaultValue` and `name`): the textarea stays
 * mounted while previewing, so the form still submits its text.
 */
export function MarkdownEditor({
	previewRepo,
	value,
	defaultValue,
	onChange,
	...textarea
}: MarkdownEditorProps) {
	const [ownValue, setOwnValue] = useState(String(defaultValue ?? ""));
	const text = value === undefined ? ownValue : String(value);
	return (
		<Tabs defaultValue="write" className="gap-2">
			<TabsList variant="line" className="h-auto">
				<TabsTrigger value="write" className="flex-none">
					Write
				</TabsTrigger>
				<TabsTrigger value="preview" className="flex-none">
					Preview
				</TabsTrigger>
			</TabsList>
			<TabsContent value="write" keepMounted>
				<Textarea
					{...textarea}
					value={value}
					defaultValue={value === undefined ? defaultValue : undefined}
					onChange={(event) => {
						if (value === undefined) setOwnValue(event.target.value);
						onChange?.(event);
					}}
				/>
			</TabsContent>
			<TabsContent
				value="preview"
				className="min-h-32 rounded-[13px] border border-bjork-border-muted px-4 py-3"
			>
				{text.trim() ? (
					<Suspense fallback={<Skeleton className="h-20" />}>
						<MarkdownRenderer
							content={text}
							owner={previewRepo?.owner}
							name={previewRepo?.name}
							repoId={previewRepo?.id}
						/>
					</Suspense>
				) : (
					<p className="text-bjork-text-soft">Nothing to preview</p>
				)}
			</TabsContent>
		</Tabs>
	);
}
