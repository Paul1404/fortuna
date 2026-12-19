import type { IsoDate } from "./dates";

// Currency conversion for aggregation. Rates are "1 base = rate quote" and
// looked up as the latest rate at or before the requested date. Conversions
// that lack a rate are reported, never silently zeroed or summed as-is.

export type FxRate = {
	date: IsoDate;
	base: string;
	quote: string;
	rate: number;
};

export type ConversionResult = {
	amountMinor: number;
	/** True when a rate was needed but none existed for the pair. */
	missing: boolean;
};

export type EcbDay = { date: IsoDate; rates: Record<string, number> };

function latest<T extends { date: string }>(rows: readonly T[], date: string) {
	let lo = 0;
	let hi = rows.length;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		if (rows[mid].date <= date) lo = mid + 1;
		else hi = mid;
	}
	return rows[lo - 1] ?? null;
}

export class FxTable {
	private readonly byPair = new Map<string, FxRate[]>();

	constructor(
		rates: readonly FxRate[] = [],
		private readonly publications: readonly EcbDay[] = [],
	) {
		for (const r of rates) {
			if (!Number.isFinite(r.rate) || r.rate <= 0) continue;
			const key = pairKey(r.base, r.quote);
			const list = this.byPair.get(key) ?? [];
			list.push(r);
			this.byPair.set(key, list);
		}
		for (const list of this.byPair.values()) {
			list.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
		}
	}

	rate(from: string, to: string, date: IsoDate): number | null {
		return this.observation(from, to, date)?.rate ?? null;
	}

	// Publications are ascending. Both legs must exist on the selected day.
	// A suspended currency must not carry forward from an older publication.
	observation(from: string, to: string, date: IsoDate) {
		const f = from.toUpperCase(),
			t = to.toUpperCase();
		if (f === t) return { date, rate: 1 };
		const direct = latest(this.byPair.get(pairKey(f, t)) ?? [], date);
		const inverse = latest(this.byPair.get(pairKey(t, f)) ?? [], date);
		const saved =
			inverse && (!direct || inverse.date > direct.date)
				? { date: inverse.date, rate: 1 / inverse.rate }
				: direct;
		const day = latest(this.publications, date);
		if (!day || (saved && saved.date >= day.date)) return saved;
		const a = f === "EUR" ? 1 : day.rates[f];
		const b = t === "EUR" ? 1 : day.rates[t];
		return a && b ? { date: day.date, rate: b / a } : saved;
	}

	convert(
		amountMinor: number,
		from: string,
		to: string,
		date: IsoDate,
	): ConversionResult {
		const r = this.rate(from, to, date);
		if (r === null) return { amountMinor: 0, missing: true };
		return { amountMinor: Math.round(amountMinor * r), missing: false };
	}
}

function pairKey(base: string, quote: string): string {
	return `${base.toUpperCase()}/${quote.toUpperCase()}`;
}

/**
 * Sum a list of amounts in mixed currencies into one base-currency total.
 * Returns the total plus the currencies that could not be converted.
 */
export function sumInBase(
	items: readonly { amountMinor: number; currency: string; date?: IsoDate }[],
	base: string,
	fx: FxTable,
	date: IsoDate,
): { totalMinor: number; unconverted: string[] } {
	let total = 0;
	const unconverted = new Set<string>();
	for (const item of items) {
		const result = fx.convert(
			item.amountMinor,
			item.currency,
			base,
			item.date ?? date,
		);
		if (result.missing) unconverted.add(item.currency.toUpperCase());
		else total += result.amountMinor;
	}
	return { totalMinor: total, unconverted: Array.from(unconverted) };
}
