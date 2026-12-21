import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { MAX_THREAD_REFERENCES } from "@/lib/limits";
import { repositoryThreadReferencesQueryOptions } from "@/lib/query-options";
import {
	createMarkdownReferencePattern,
	createReferenceResolver,
} from "@/lib/reference-patterns";

export function useThreadReferenceResolver(
	text: string,
	repoId?: number,
	owner?: string,
	name?: string,
) {
	const numbers = useMemo(() => {
		if (!repoId || !owner || !name) return [];
		const matches = new Set<number>();
		for (const match of text.matchAll(createMarkdownReferencePattern())) {
			const sameRepo =
				match[1]?.toLowerCase() === owner.toLowerCase() &&
				match[2]?.toLowerCase() === name.toLowerCase();
			const number = Number(match[7] ?? (sameRepo ? match[3] : undefined));
			if (number > 0 && number <= 2_147_483_647) matches.add(number);
			if (matches.size === MAX_THREAD_REFERENCES) break;
		}
		return [...matches].sort((a, b) => a - b);
	}, [text, repoId, owner, name]);

	const { data } = useQuery(
		repositoryThreadReferencesQueryOptions(repoId ?? 0, numbers),
	);
	return useMemo(
		() =>
			data &&
			createReferenceResolver(
				data.filter((row) => row.kind === "issue").map((row) => row.number),
				data
					.filter((row) => row.kind === "pull_request")
					.map((row) => row.number),
			),
		[data],
	);
}
