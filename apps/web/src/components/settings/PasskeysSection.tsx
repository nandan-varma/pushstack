import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { KeyRound } from "lucide-react";
import { useState } from "react";
import { RelativeTime } from "@/components/RelativeTime";
import { Section } from "@/components/Section";
import { Button } from "@/components/ui/button";
import { FieldError } from "@/components/ui/field-error";
import { Input } from "@/components/ui/input";
import { LoadingButton } from "@/components/ui/loading-button";
import { Skeleton } from "@/components/ui/skeleton";
import { authClient } from "@/lib/auth-client";
import { passkeysQueryOptions, queryKeys } from "@/lib/query-options";

export function PasskeysSection() {
	const queryClient = useQueryClient();
	const passkeys = useQuery(passkeysQueryOptions());
	const [name, setName] = useState("");
	const refresh = () =>
		queryClient.invalidateQueries({ queryKey: queryKeys.passkeys });

	const add = useMutation({
		mutationFn: async () => {
			const result = await authClient.passkey.addPasskey({
				name: name.trim() || undefined,
			});
			if (result?.error)
				throw new Error(result.error.message || "Could not add the passkey");
		},
		onSuccess: () => {
			setName("");
			return refresh();
		},
	});

	const remove = useMutation({
		mutationFn: async (id: string) => {
			const { error } = await authClient.passkey.deletePasskey({ id });
			if (error)
				throw new Error(error.message || "Could not remove the passkey");
		},
		onSuccess: refresh,
	});

	return (
		<Section
			title="Passkeys"
			description="Sign in with your fingerprint, face or device PIN instead of a password."
		>
			<div className="space-y-4">
				{passkeys.isPending ? (
					<Skeleton className="h-11 w-full" />
				) : passkeys.isError ? (
					<FieldError>{passkeys.error.message}</FieldError>
				) : passkeys.data && passkeys.data.length > 0 ? (
					<ul className="divide-y divide-border rounded-lg border border-border">
						{passkeys.data.map((key) => (
							<li
								key={key.id}
								className="flex items-center gap-3 px-3 py-2.5 text-sm"
							>
								<KeyRound className="size-4 shrink-0 text-muted-foreground" />
								<span className="min-w-0 flex-1 truncate font-medium">
									{key.name || "Passkey"}
								</span>
								{key.createdAt && (
									<span className="text-xs text-muted-foreground">
										Added <RelativeTime date={key.createdAt} />
									</span>
								)}
								<Button
									variant="ghost"
									size="sm"
									disabled={remove.isPending}
									onClick={() => remove.mutate(key.id)}
								>
									Remove
								</Button>
							</li>
						))}
					</ul>
				) : (
					<p className="text-sm text-muted-foreground">No passkeys yet.</p>
				)}
				<form
					className="flex flex-col gap-2 sm:flex-row"
					onSubmit={(e) => {
						e.preventDefault();
						add.mutate();
					}}
				>
					<Input
						aria-label="Passkey name"
						placeholder="Name, such as MacBook"
						value={name}
						onChange={(e) => setName(e.target.value)}
						className="sm:max-w-xs"
					/>
					<LoadingButton
						type="submit"
						variant="outline"
						isLoading={add.isPending}
						loadingLabel="Waiting for passkey…"
					>
						Add passkey
					</LoadingButton>
				</form>
				<FieldError>{add.error?.message ?? remove.error?.message}</FieldError>
			</div>
		</Section>
	);
}
