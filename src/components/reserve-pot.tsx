import { ChevronDown } from "lucide-react";
import type { ReservePot as Pot } from "@/domain/progress";
import { Money } from "@/lib/format";
import { cn } from "@/lib/utils";

export function ReservePot({
	pot,
	currency,
	className,
}: {
	pot: Pot;
	currency: string;
	className?: string;
}) {
	const covered = Math.min(pot.bankCashMinor, pot.reserveMinor);
	const coverage = covered > 0 && pot.percent === 0 ? "< 1" : pot.percent;
	return (
		<details className={cn("@container group min-w-0", className)}>
			<summary className="flex cursor-pointer list-none flex-wrap items-center gap-x-5 gap-y-3 rounded-control outline-offset-4 focus-visible:outline-2 focus-visible:outline-focus [&::-webkit-details-marker]:hidden">
				<span className="flex min-w-0 flex-1 basis-48 items-center gap-3">
					<span className="relative grid size-16 shrink-0 place-items-center text-sm font-semibold tabular-nums">
						<svg
							viewBox="0 0 64 64"
							aria-hidden
							className="absolute inset-0 -rotate-90 fill-none"
							strokeWidth="5"
						>
							<circle
								cx="32"
								cy="32"
								r="28"
								stroke="currentColor"
								className="text-border"
							/>
							{covered > 0 && (
								<circle
									cx="32"
									cy="32"
									r="28"
									pathLength="100"
									strokeDasharray={`${(100 * covered) / pot.reserveMinor} 100`}
									stroke="currentColor"
									className={pot.full ? "text-positive" : "text-brand"}
								/>
							)}
						</svg>
						{coverage} %
					</span>
					<span className="min-w-0 break-words">
						<span className="block text-[15px] font-semibold text-text">
							{covered === 0 ? "Reserve leer" : "Reserve"}
						</span>
						<span className="text-sm text-text-secondary">
							{pot.full ? (
								"Vollständig gedeckt"
							) : (
								<>
									Es fehlen{" "}
									<Money
										amountMinor={pot.reserveMinor - covered}
										currency={currency}
										weight="medium"
									/>
								</>
							)}
						</span>
					</span>
				</span>
				<span className="order-last flex grow basis-full flex-wrap justify-between gap-x-5 gap-y-2 @min-[38rem]:order-none @min-[38rem]:basis-60">
					<span>
						<span className="block text-xs text-text-secondary">Verfügbar</span>
						<Money amountMinor={pot.bankCashMinor} currency={currency} />
					</span>
					<span>
						<span className="block text-xs text-text-secondary">
							Reserveziel
						</span>
						<Money amountMinor={pot.reserveMinor} currency={currency} />
					</span>
				</span>
				<span className="flex items-center gap-1 text-xs font-medium text-brand group-hover:underline pointer-coarse:min-h-11">
					<span className="@max-[38rem]:sr-only">Berechnung</span>
					<ChevronDown
						aria-hidden
						className="size-4 transition-transform group-open:rotate-180"
					/>
				</span>
			</summary>
			<div className="mt-3 space-y-1 border-l-2 border-brand pl-3 text-sm text-text-secondary">
				<p>
					Davon für die Reserve{" "}
					<Money amountMinor={covered} currency={currency} />
				</p>
				<p className="break-words">{pot.note}</p>
			</div>
		</details>
	);
}
