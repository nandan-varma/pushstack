import { ChevronDown, Code2, Download } from "lucide-react";
import { CopyField } from "@/components/CopyField";
import { Button, buttonVariants } from "@/components/ui/button";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@/components/ui/popover";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { getCloneUrl, getGitBaseUrl } from "@/lib/git-utils";

/** GitHub's "Code" menu: clone with git or gh, or download the ref as a ZIP. */
export function CodeButton({
	owner,
	name,
	gitRef,
}: {
	owner: string;
	name: string;
	/** Branch, tag or commit the ZIP is made from. */
	gitRef: string;
}) {
	const zipHref = `/${owner}/${name}/archive/${gitRef.split("/").map(encodeURIComponent).join("/")}.zip`;
	return (
		<Popover>
			<PopoverTrigger render={<Button size="sm" />}>
				<Code2 aria-hidden="true" />
				Code
				<ChevronDown aria-hidden="true" />
			</PopoverTrigger>
			<PopoverContent align="end" className="w-[22rem]">
				<Tabs defaultValue="https">
					<TabsList>
						<TabsTrigger value="https">HTTPS</TabsTrigger>
						<TabsTrigger value="gh">GitHub CLI</TabsTrigger>
					</TabsList>
					<TabsContent value="https" className="space-y-2 pt-2">
						<CopyField
							value={getCloneUrl(owner, name)}
							label="Copy clone URL"
						/>
						<p className="text-xs text-bjork-text-soft">
							Clone with git, using a personal access token as the password.
						</p>
					</TabsContent>
					<TabsContent value="gh" className="space-y-2 pt-2">
						<CopyField
							value={`gh repo clone ${getGitBaseUrl()}/${owner}/${name}`}
							label="Copy gh command"
						/>
						<p className="text-xs text-bjork-text-soft">
							Works with the stock GitHub CLI after{" "}
							<code>gh auth login --hostname</code>.
						</p>
					</TabsContent>
				</Tabs>
				<a
					href={zipHref}
					download
					className={buttonVariants({
						variant: "ghost",
						size: "sm",
						className: "justify-start",
					})}
				>
					<Download aria-hidden="true" />
					Download ZIP
				</a>
			</PopoverContent>
		</Popover>
	);
}
