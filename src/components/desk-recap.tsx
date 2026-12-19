import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ArrowRight, Check, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import type { MonthlyRecap } from "@/domain/monthly-recap";
import { Money } from "@/lib/format";
import { reportError } from "@/lib/forms";
import { orpc } from "@/lib/orpc";

/** The three sentences, as Hr. Körner wrote them. */
export function RecapSentences({ recap }: { recap: MonthlyRecap }) {
	const { incomeMinor, expenseMinor, netMinor } = recap.numbers;
	const scale = Math.max(incomeMinor, expenseMinor, 1);
	return (
		<div className="flex flex-wrap items-center gap-x-6 gap-y-4">
			{recap.enoughData && (
				<dl className="min-w-0 flex-1 basis-64 space-y-3 text-sm">
					{[
						{ label: "Einnahmen", amount: incomeMinor, color: "bg-brand" },
						{
							label: "Ausgaben",
							amount: expenseMinor,
							color: "bg-text-secondary",
						},
					].map(({ label, amount, color }) => (
						<div
							key={label}
							className="flex flex-wrap justify-between gap-x-2 gap-y-1"
						>
							<dt className="text-text-secondary">{label}</dt>
							<dd>
								<Money amountMinor={amount} />
							</dd>
							<dd
								aria-hidden
								className="h-1.5 w-full overflow-hidden rounded-sm bg-surface-sunken"
							>
								<div
									className={`${color} h-full`}
									style={{ width: `${(100 * amount) / scale}%` }}
								/>
							</dd>
						</div>
					))}
					<div className="flex flex-wrap items-baseline justify-between gap-x-2">
						<dt>{netMinor < 0 ? "Defizit" : "Überschuss"}</dt>
						<dd>
							<Money
								amountMinor={netMinor}
								signed
								tone="auto"
								className="text-lg"
							/>
						</dd>
					</div>
				</dl>
			)}
			<ol className="min-w-0 flex-[2_1_26rem] divide-y divide-border text-sm leading-relaxed text-text">
				{recap.sentences.map((sentence) => (
					<li key={sentence} className="break-words py-2 first:pt-0 last:pb-0">
						{sentence}
					</li>
				))}
			</ol>
		</div>
	);
}

/**
 * "Ihr August in drei Sätzen", on the desk in a month's first days until
 * the owner has read it. Both "Gelesen" and the close button mark it read on
 * the server, so it does not come back on another device.
 */
export function DeskRecapCard() {
	const queryClient = useQueryClient();
	const { data: recap } = useQuery(orpc.desk.recap.queryOptions());
	const read = useMutation(
		orpc.desk.recapRead.mutationOptions({
			onSuccess: () => {
				queryClient.setQueryData(orpc.desk.recap.queryKey(), null);
			},
			onError: reportError,
		}),
	);
	if (!recap) return null;
	const markRead = () => read.mutate({ month: recap.month });
	return (
		<Card aria-label={recap.title}>
			<CardHeader
				title={recap.title}
				subtitle="Hr. Körners Monatsrückblick"
				action={
					<Button
						variant="ghost"
						size="sm"
						aria-label="Rückblick schließen"
						onClick={markRead}
						disabled={read.isPending}
					>
						<X />
					</Button>
				}
			/>
			<CardBody className="space-y-3">
				<RecapSentences recap={recap} />
				<div className="flex flex-wrap items-center gap-x-4 gap-y-2 max-sm:[&>button]:w-full">
					<Button
						variant="outline"
						size="sm"
						onClick={markRead}
						disabled={read.isPending}
					>
						<Check /> Gelesen
					</Button>
					<Link
						to="/hr-koerner"
						search={{ recap: recap.month }}
						className="inline-flex items-center gap-1 text-xs text-brand hover:underline pointer-coarse:min-h-11"
					>
						Frühere Rückblicke <ArrowRight className="size-3" />
					</Link>
				</div>
			</CardBody>
		</Card>
	);
}
