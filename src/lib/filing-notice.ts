import { useMutation } from "@tanstack/react-query";
import { toast } from "sonner";
import { useInvalidateAll } from "@/lib/forms";
import { orpc } from "@/lib/orpc";

export function useFilingNotice() {
	const invalidate = useInvalidateAll();
	const unfileAfterSync = useMutation(
		orpc.desk.unfile.mutationOptions({
			onSuccess: async (result) => {
				await invalidate();
				toast.success(
					result.cleared === 1
						? "1 Buchung ist wieder offen"
						: `${result.cleared} Buchungen sind wieder offen`,
				);
			},
			onError: () => toast.error("Rückgängig ging nicht"),
		}),
	);
	return (transactionIds: string[] = []) => {
		if (!transactionIds.length) return;
		toast(
			transactionIds.length === 1
				? "Hr. Körner hat 1 Buchung abgelegt"
				: `Hr. Körner hat ${transactionIds.length} Buchungen abgelegt`,
			{
				duration: 30_000,
				action: {
					label: "Rückgängig",
					onClick: () => unfileAfterSync.mutate({ transactionIds }),
				},
			},
		);
	};
}
