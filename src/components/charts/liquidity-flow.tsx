import { Link } from "@tanstack/react-router";
import { useCallback, useState } from "react";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import type {
	LiquidityItem,
	LiquidityStructure,
	LiquidityTier,
} from "@/domain/desk-contract";
import { useFormat } from "@/lib/format";
import { hrefLink } from "@/lib/href-link";
import { ribbon } from "./sankey";
import { useMeasure } from "./use-measure";

const tiers = {
	now: ["Sofort", 1],
	exchange: ["Börsenhandel", 3],
	otherDepot: ["Ungeklärt", 7],
	locked: ["Gebunden", 6],
	sellable: ["Verkäuflich", 4],
} as const;

type Entry = {
	tier: LiquidityTier;
	name: string;
	valueMinor: number;
	id: string;
};

function sources(items: LiquidityItem[], limit: number): Entry[] {
	if (items.length <= limit) return items;
	// Keep the broker balance visible even when smaller than other accounts.
	const cash = items.filter((item) => item.id.startsWith("depot-cash:"));
	const others = items.filter((item) => !item.id.startsWith("depot-cash:"));
	const count = Math.max(1, limit - 1 - cash.length);
	if (others.length <= count + 1) return items;
	const rest = others.slice(count);
	return [
		...others.slice(0, count),
		...cash,
		{
			id: `more-${rest[0].tier}`,
			tier: rest[0].tier,
			name: `${rest.length} weitere`,
			valueMinor: rest.reduce((sum, item) => sum + item.valueMinor, 0),
		},
	];
}

export function LiquidityFlow({
	liquidity,
}: {
	liquidity: LiquidityStructure;
}) {
	const [ref, width] = useMeasure<HTMLDivElement>();
	const [heights, setHeights] = useState<Record<string, number>>({});
	const measureLabel = useCallback((button: HTMLButtonElement | null) => {
		if (!button) return;
		const key = button.dataset.node;
		if (!key) return;
		const observer = new ResizeObserver(() => {
			const height = button.offsetHeight;
			setHeights((prev) =>
				prev[key] === height ? prev : { ...prev, [key]: height },
			);
		});
		observer.observe(button);
		return () => observer.disconnect();
	}, []);
	const [selected, select] = useState<LiquidityTier | null>(null);
	const f = useFormat();
	const money = (value: number) => f.money(value, liquidity.baseCurrency);
	const narrow = width < 620;
	const groups = (Object.keys(tiers) as LiquidityTier[])
		.filter((tier) => liquidity.items.some((item) => item.tier === tier))
		.map((tier) => ({
			tier,
			id: tier,
			name: tiers[tier][0],
			valueMinor: liquidity.totals[tier],
		}));
	const total = groups.reduce((sum, g) => sum + g.valueMinor, 0);
	if (!groups.length)
		return (
			<p className="text-sm text-text-muted">Keine Vermögenswerte vorhanden.</p>
		);
	const leaves = groups.flatMap(({ tier }) =>
		sources(
			liquidity.items.filter((item) => item.tier === tier),
			narrow ? 2 : 4,
		),
	);
	const color = (tier: LiquidityTier) =>
		`var(--fortuna-chart-${tiers[tier][1]})`;
	const start = Math.round(width * (narrow ? 0.39 : 0.23));
	const mid = Math.round(width * (narrow ? 0.83 : 0.59));
	const end = narrow ? width - 6 : Math.round(width * 0.82);
	const bar = narrow ? 4 : 6;
	const scale = (narrow ? 126 : 190) / Math.max(1, total);
	// Label slots can grow without changing the common value scale.
	function column(entries: Entry[], x: number, labelWidth: number) {
		let height = 0;
		const nodes = entries.map((entry) => {
			const size = entry.valueMinor * scale;
			const slot = Math.max(size + 12, (heights[entry.id] ?? 44) + 4);
			const y = height + (slot - size) / 2;
			height += slot;
			return { ...entry, x, y, size, labelWidth };
		});
		return { nodes, height };
	}
	const left = column(leaves, start, start - 4);
	const middle = column(groups, mid, Math.min(mid - start - 12, 150));
	const height = Math.max(left.height, middle.height, 210);
	for (const col of [left, middle])
		for (const node of col.nodes) node.y += (height - col.height) / 2;
	let cursor = (height - total * scale) / 2;
	const totalLabel = (
		<div className="text-sm [overflow-wrap:anywhere]">
			Gesamtvermögen
			<strong className="amount whitespace-normal block text-base">
				{money(total)}
			</strong>
		</div>
	);
	const details = selected
		? liquidity.items.filter((item) => item.tier === selected)
		: [];
	// Signed corrections cannot be represented by positive ribbon widths.
	const signed = liquidity.items.some((item) => item.valueMinor < 0);
	return (
		<div ref={ref}>
			{signed ? (
				<div className="space-y-2">
					{groups.map((g) => (
						<button
							type="button"
							className="block min-h-11"
							key={g.id}
							onClick={() => select(g.tier)}
						>
							{g.name} {money(g.valueMinor)}
						</button>
					))}
					{totalLabel}
				</div>
			) : (
				<>
					<div className="relative" style={{ height }}>
						<svg width={width} height={height} aria-hidden="true">
							{middle.nodes.map((group) => {
								let offset = group.y;
								const target = cursor;
								cursor += group.size;
								return (
									<g key={group.id} fill={color(group.tier)}>
										{left.nodes
											.filter((n) => n.tier === group.tier)
											.map((n) => {
												const top = offset;
												offset += n.size;
												return (
													<g key={n.id}>
														<path
															d={ribbon(
																start + bar,
																n.y,
																n.y + n.size,
																mid,
																top,
																offset,
															)}
															stroke={n.size < 1 ? color(n.tier) : undefined}
															strokeOpacity={0.35}
															fillOpacity={0.34}
														/>
														<rect
															x={start}
															y={n.y}
															width={bar}
															height={Math.max(1, n.size)}
														/>
													</g>
												);
											})}
										<path
											d={ribbon(
												mid + bar,
												group.y,
												group.y + group.size,
												end,
												target,
												cursor,
											)}
											stroke={group.size < 1 ? color(group.tier) : undefined}
											strokeOpacity={0.35}
											fillOpacity={0.46}
										/>
										<rect
											x={mid}
											y={group.y}
											width={bar}
											height={Math.max(1, group.size)}
										/>
									</g>
								);
							})}
							<rect
								x={end}
								y={(height - total * scale) / 2}
								width={bar}
								height={total * scale}
								fill="var(--fortuna-chart-1)"
							/>
						</svg>
						{[...left.nodes, ...middle.nodes].map((n) => (
							<button
								key={n.id}
								type="button"
								ref={measureLabel}
								data-node={n.id}
								aria-haspopup="dialog"
								className="absolute hyphens-auto min-h-11 -translate-y-1/2 cursor-pointer text-right text-xs leading-4 [overflow-wrap:anywhere] hover:underline"
								style={{
									top: n.y + n.size / 2,
									right: width - n.x + 4,
									width: n.labelWidth,
								}}
								onClick={() => select(n.tier)}
							>
								<span
									className={
										n.x === mid
											? "bg-surface/95 px-1 font-semibold"
											: "text-text-secondary"
									}
								>
									{n.name.replace(
										/(\p{Ll}{4})(versicherung|vertrag|konto|depot|anlage|zahlung|guthaben|beteiligung)/giu,
										"$1\u00ad$2",
									)}
								</span>
								<br />
								<span className="amount whitespace-normal bg-surface/95 px-1 font-medium">
									{money(n.valueMinor)}
								</span>
							</button>
						))}
						{!narrow && (
							<div
								className="absolute top-1/2 right-0 -translate-y-1/2"
								style={{ left: end + bar + 8 }}
							>
								{totalLabel}
							</div>
						)}
					</div>
					{narrow && <div className="mt-2 text-right">{totalLabel}</div>}
				</>
			)}
			<Dialog
				open={!!selected}
				onOpenChange={(open) => {
					if (!open) select(null);
				}}
			>
				{selected && (
					<DialogContent
						title={tiers[selected][0]}
						description={
							total > 0 && !signed
								? `${money(liquidity.totals[selected])} (${f.percent((liquidity.totals[selected] / total) * 100, 1).replace("+", "")})`
								: money(liquidity.totals[selected])
						}
					>
						<ul className="divide-y divide-border">
							{details.map((item) => (
								<li
									className="py-2 text-sm [overflow-wrap:anywhere]"
									key={item.id}
								>
									<div className="flex flex-wrap items-baseline justify-between gap-x-3">
										{item.href ? (
											<Link
												{...hrefLink(item.href)}
												className="text-brand hover:underline"
											>
												{item.name}
											</Link>
										) : (
											item.name
										)}
										<span className="amount whitespace-normal font-medium">
											{money(item.valueMinor)}
										</span>
									</div>
									{item.note && (
										<p className="text-xs text-text-secondary">{item.note}</p>
									)}
								</li>
							))}
						</ul>
					</DialogContent>
				)}
			</Dialog>
		</div>
	);
}
