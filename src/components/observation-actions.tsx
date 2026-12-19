import { useMutation } from "@tanstack/react-query";
import { ChevronDown } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "@/components/ui/menu";
import { reportError, useInvalidateAll } from "@/lib/forms";
import { orpc } from "@/lib/orpc";

export function ObservationActions({ id }: { id: string }) {
	const invalidate = useInvalidateAll();
	const update = useMutation(
		orpc.hrKoerner.updateObservation.mutationOptions({
			onSuccess: async () => {
				await invalidate();
				toast.success("Hinweis aktualisiert");
			},
			onError: reportError,
		}),
	);
	// Three equal-weight buttons wrapped into two lines on a phone for every
	// observation; one trigger keeps the row calm and the choices explained.
	return (
		<Menu>
			<MenuTrigger asChild>
				<Button variant="outline" size="sm" disabled={update.isPending}>
					Entscheiden <ChevronDown />
				</Button>
			</MenuTrigger>
			<MenuContent>
				<MenuItem onSelect={() => update.mutate({ id, status: "intentional" })}>
					Absichtlich
					<span className="text-xs text-text-muted">
						So gewollt, nicht mehr melden
					</span>
				</MenuItem>
				<MenuItem
					onSelect={() =>
						update.mutate({
							id,
							status: "snoozed",
							snoozedUntil: new Date(Date.now() + 7 * 86_400_000),
						})
					}
				>
					7 Tage pausieren
					<span className="text-xs text-text-muted">
						Danach wieder vorlegen
					</span>
				</MenuItem>
				<MenuItem onSelect={() => update.mutate({ id, status: "dismissed" })}>
					Ausblenden
					<span className="text-xs text-text-muted">
						Diesen Hinweis verwerfen
					</span>
				</MenuItem>
			</MenuContent>
		</Menu>
	);
}
