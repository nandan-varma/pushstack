import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useRouterState } from "@tanstack/react-router";
import { FileIcon } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import {
	Dialog,
	DialogContent,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import {
	repositoryByNameQueryOptions,
	repositoryCommitQueryOptions,
	repositoryFilePathsQueryOptions,
} from "@/lib/query-options";
import {
	createShortcutMatcher,
	fuzzyScore,
	isTypingTarget,
	SHORTCUTS,
	type ShortcutId,
	type ShortcutScope,
} from "@/lib/shortcuts";

/** Results the file finder renders at once. */
const FINDER_RESULTS = 50;

const SOURCE_ROUTES = new Set([
	"/$owner/$name/blob/$branch/$",
	"/$owner/$name/blame/$branch/$",
	"/$owner/$name/tree/$branch/$",
]);

type Params = {
	owner?: string;
	name?: string;
	branch?: string;
	_splat?: string;
};

/**
 * GitHub's keyboard shortcuts, from the registry in `lib/shortcuts.ts`. One
 * window listener; nothing fires while typing in a field or with a modifier.
 */
export function KeyboardShortcuts() {
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const match = useRouterState({
		select: (s) => {
			const last = s.matches[s.matches.length - 1];
			return {
				routeId: last?.routeId ?? "",
				params: (last?.params ?? {}) as Params,
			};
		},
	});
	const [open, setOpen] = useState<"help" | "finder" | "line" | null>(null);
	const latest = useRef(match);
	latest.current = match;

	useEffect(() => {
		const matcher = createShortcutMatcher();
		const run = async (id: ShortcutId) => {
			const { routeId, params } = latest.current;
			const { owner, name } = params;
			const inRepo = Boolean(owner && name);
			const repoPath = { owner: owner ?? "", name: name ?? "" };
			const source = SOURCE_ROUTES.has(routeId) && params.branch !== undefined;
			switch (id) {
				case "help":
					return setOpen("help");
				case "search": {
					const input = document.querySelector<HTMLInputElement>(
						"[data-global-search]",
					);
					if (input?.offsetParent) return input.focus();
					return navigate({
						to: "/search",
						search: { q: undefined, type: undefined },
					});
				}
				case "go-code":
					return inRepo && navigate({ to: "/$owner/$name", params: repoPath });
				case "go-issues":
					return (
						inRepo && navigate({ to: "/$owner/$name/issues", params: repoPath })
					);
				case "go-pulls":
					return (
						inRepo && navigate({ to: "/$owner/$name/pulls", params: repoPath })
					);
				case "go-discussions":
					return (
						inRepo &&
						navigate({ to: "/$owner/$name/discussions", params: repoPath })
					);
				case "go-wiki":
					return (
						inRepo && navigate({ to: "/$owner/$name/wiki", params: repoPath })
					);
				case "file-finder":
					return inRepo && setOpen("finder");
				case "goto-line":
					return routeId === "/$owner/$name/blob/$branch/$" && setOpen("line");
				case "blame":
					if (routeId !== "/$owner/$name/blob/$branch/$") return;
					return navigate({
						to: "/$owner/$name/blame/$branch/$",
						params: {
							...repoPath,
							branch: params.branch ?? "",
							_splat: params._splat ?? "",
						},
					});
				case "permalink": {
					if (
						!source ||
						!params.branch ||
						/^[0-9a-f]{40}$/i.test(params.branch)
					)
						return;
					const repo = await queryClient.ensureQueryData(
						repositoryByNameQueryOptions(repoPath),
					);
					if (!repo) return;
					const commit = await queryClient.ensureQueryData(
						repositoryCommitQueryOptions({
							repoId: repo.id,
							rev: params.branch,
						}),
					);
					return navigate({
						to: routeId as "/$owner/$name/blob/$branch/$",
						params: {
							...repoPath,
							branch: commit.sha,
							_splat: params._splat ?? "",
						},
						hash: window.location.hash.slice(1) || undefined,
						replace: true,
					});
				}
				case "new-issue":
					return (
						routeId === "/$owner/$name/issues" &&
						navigate({ to: "/$owner/$name/issues/new", params: repoPath })
					);
				case "next-row":
				case "previous-row":
					return moveRowFocus(id === "next-row" ? 1 : -1);
			}
		};
		const onKeyDown = (event: KeyboardEvent) => {
			if (
				event.defaultPrevented ||
				event.metaKey ||
				event.ctrlKey ||
				event.altKey
			) {
				return;
			}
			if (isTypingTarget(event.target)) return;
			if (document.querySelector("[role=dialog][data-open]")) return;
			const shortcut = matcher(event.key, event.timeStamp);
			if (!shortcut) return;
			event.preventDefault();
			void run(shortcut.id);
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [navigate, queryClient]);

	const close = (next: boolean) => !next && setOpen(null);
	return (
		<>
			<Dialog open={open === "help"} onOpenChange={close}>
				<ShortcutHelp />
			</Dialog>
			<Dialog open={open === "finder"} onOpenChange={close}>
				{open === "finder" && match.params.owner && match.params.name && (
					<FileFinder
						owner={match.params.owner}
						name={match.params.name}
						rev={
							SOURCE_ROUTES.has(match.routeId) ? match.params.branch : undefined
						}
						onDone={() => setOpen(null)}
					/>
				)}
			</Dialog>
			<Dialog open={open === "line"} onOpenChange={close}>
				{open === "line" && <GoToLine onDone={() => setOpen(null)} />}
			</Dialog>
		</>
	);
}

/** Focus the next or previous `[data-shortcut-row]` on the page (j/k). */
function moveRowFocus(step: 1 | -1) {
	const rows = [
		...document.querySelectorAll<HTMLElement>("[data-shortcut-row]"),
	];
	if (rows.length === 0) return;
	const current = rows.indexOf(document.activeElement as HTMLElement);
	const next =
		current === -1 ? (step === 1 ? 0 : rows.length - 1) : current + step;
	const row = rows[Math.max(0, Math.min(rows.length - 1, next))];
	row?.focus();
	row?.scrollIntoView({ block: "nearest" });
}

function Keys({ keys }: { keys: readonly string[] }) {
	const steps = keys.map((key, index) => ({
		key,
		first: index === 0,
		id: keys.slice(0, index + 1).join(" "),
	}));
	return (
		<span className="flex items-center gap-1">
			{steps.map(({ key, first, id }) => (
				<span key={id} className="flex items-center gap-1">
					{!first && <span className="text-xs text-bjork-text-soft">then</span>}
					<kbd className="min-w-6 rounded-[6px] border border-bjork-border bg-bjork-surface-muted px-1.5 py-0.5 text-center font-mono text-xs text-bjork-text">
						{key}
					</kbd>
				</span>
			))}
		</span>
	);
}

function ShortcutHelp() {
	const scopes = [...new Set(SHORTCUTS.map((s) => s.scope))] as ShortcutScope[];
	return (
		<DialogContent className="sm:max-w-lg">
			<DialogHeader>
				<DialogTitle>Keyboard shortcuts</DialogTitle>
			</DialogHeader>
			<div className="grid max-h-[65vh] gap-5 overflow-y-auto pr-1">
				{scopes.map((scope) => (
					<section key={scope}>
						<h3 className="mb-2 text-xs font-semibold tracking-wide text-bjork-text-soft uppercase">
							{scope}
						</h3>
						<ul className="grid gap-1.5">
							{SHORTCUTS.filter((s) => s.scope === scope).map((s) => (
								<li
									key={s.keys.join(" ")}
									className="flex items-center justify-between gap-4"
								>
									<span className="text-bjork-text-medium">{s.label}</span>
									<Keys keys={s.keys} />
								</li>
							))}
						</ul>
					</section>
				))}
			</div>
		</DialogContent>
	);
}

function FileFinder({
	owner,
	name,
	rev,
	onDone,
}: {
	owner: string;
	name: string;
	rev?: string;
	onDone: () => void;
}) {
	const navigate = useNavigate();
	const [query, setQuery] = useState("");
	const [active, setActive] = useState(0);
	const { data: repo } = useQuery(
		repositoryByNameQueryOptions({ owner, name }),
	);
	const ref = rev ?? repo?.defaultBranch ?? "";
	const { data, isPending } = useQuery({
		...repositoryFilePathsQueryOptions(repo?.id ?? 0, ref),
		enabled: !!repo && !!ref,
	});
	const results = useMemo(() => {
		const paths = data?.paths ?? [];
		if (!query.trim()) return paths.slice(0, FINDER_RESULTS);
		return paths
			.map((path) => ({ path, score: fuzzyScore(query, path) }))
			.filter(
				(hit): hit is { path: string; score: number } => hit.score !== null,
			)
			.sort((a, b) => b.score - a.score)
			.slice(0, FINDER_RESULTS)
			.map((hit) => hit.path);
	}, [data, query]);
	const open = (path: string) => {
		onDone();
		navigate({
			to: "/$owner/$name/blob/$branch/$",
			params: { owner, name, branch: ref, _splat: path },
		});
	};
	return (
		<DialogContent
			className="top-[15vh] translate-y-0 gap-3 sm:max-w-xl"
			showCloseButton={false}
		>
			<DialogTitle className="sr-only">Find a file</DialogTitle>
			<Input
				autoFocus
				value={query}
				placeholder={`Find a file in ${owner}/${name}`}
				onChange={(event) => {
					setQuery(event.target.value);
					setActive(0);
				}}
				onKeyDown={(event) => {
					if (event.key === "ArrowDown" || event.key === "ArrowUp") {
						event.preventDefault();
						const step = event.key === "ArrowDown" ? 1 : -1;
						setActive((i) =>
							Math.max(0, Math.min(results.length - 1, i + step)),
						);
					} else if (event.key === "Enter" && results[active]) {
						event.preventDefault();
						open(results[active]);
					}
				}}
			/>
			<div className="h-[min(60vh,420px)] overflow-y-auto">
				{isPending ? (
					<Skeleton className="h-full" />
				) : results.length === 0 ? (
					<p className="px-2 py-6 text-center text-bjork-text-muted">
						No matching files
					</p>
				) : (
					<ul aria-label="Files">
						{results.map((path, index) => (
							<li key={path}>
								<button
									type="button"
									aria-current={index === active}
									onClick={() => open(path)}
									onMouseMove={() => setActive(index)}
									className={`flex h-8 w-full items-center gap-2 rounded-[8px] px-2 text-left font-mono text-[13px] ${index === active ? "bg-bjork-surface-active text-bjork-text" : "text-bjork-text-medium"}`}
								>
									<FileIcon className="size-3.5 shrink-0 text-bjork-text-soft" />
									<span className="truncate">{path}</span>
								</button>
							</li>
						))}
					</ul>
				)}
				{data?.truncated && (
					<p className="px-2 pt-2 text-xs text-bjork-text-soft">
						This repository has more files than the finder lists.
					</p>
				)}
			</div>
		</DialogContent>
	);
}

function GoToLine({ onDone }: { onDone: () => void }) {
	const [value, setValue] = useState("");
	return (
		<DialogContent className="sm:max-w-xs">
			<DialogHeader>
				<DialogTitle>Jump to line</DialogTitle>
			</DialogHeader>
			<form
				onSubmit={(event) => {
					event.preventDefault();
					const line = Number.parseInt(value, 10);
					if (!Number.isFinite(line) || line < 1) return;
					onDone();
					window.location.hash = `L${line}`;
				}}
			>
				<Input
					autoFocus
					inputMode="numeric"
					pattern="[0-9]*"
					value={value}
					onChange={(event) => setValue(event.target.value)}
					aria-label="Line number"
				/>
			</form>
		</DialogContent>
	);
}
