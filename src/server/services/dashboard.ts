import {
	addDays,
	addMonths,
	daysBetween,
	endOfMonth,
	startOfMonth,
	todayIso,
} from "@/domain/dates";
import { listAccounts } from "./accounts";
import { cashflowReport } from "./cashflow";
import { cashflowForecast } from "./forecast";
import {
	comparableHistory,
	holdingsBreakdown,
	type NetWorthHistoryPoint,
} from "./net-worth";
import { upcomingRecurring } from "./recurring";
import { getSettings } from "./settings";
import { listTransactions } from "./transactions";

export type PeriodDelta = {
	label: string;
	date: string;
	netWorthMinor: number | null;
	assetsMinor: number | null;
	liabilitiesMinor: number | null;
	investableMinor: number | null;
};

/** Annualised growth between two values over `days`; null when not meaningful. */
export function cagr(
	startMinor: number,
	endMinor: number,
	days: number,
): number | null {
	if (startMinor <= 0 || endMinor <= 0 || days < 30) return null;
	const rate = ((endMinor / startMinor) ** (365 / days) - 1) * 100;
	return Number.isFinite(rate) && Math.abs(rate) <= 1000 ? rate : null;
}

export async function dashboard(userId: string) {
	const today = todayIso();
	const yearStart = addDays(`${today.slice(0, 4)}-01-01`, -1);
	const [
		settings,
		series,
		accounts,
		cashflow,
		forecast,
		upcoming,
		recent,
		holdings,
	] = await Promise.all([
		getSettings(userId),
		comparableHistory(userId, 12, "daily", [
			addDays(today, -1),
			addDays(today, -7),
			addMonths(today, -1),
			yearStart,
		]),
		listAccounts(userId),
		cashflowReport(userId, {
			from: startOfMonth(addMonths(today, -5)),
			to: endOfMonth(today),
			months: 6,
		}),
		cashflowForecast(userId, { horizonDays: 90 }),
		upcomingRecurring(userId, 30),
		listTransactions(userId, { limit: 10, includeTransfers: true }),
		holdingsBreakdown(userId),
	]);
	const {
		current: netWorth,
		extra: [dayAgo, weekAgo, monthAgo, ytd],
	} = series;
	const gap = netWorth.unconvertedCurrencies.length > 0;
	const valid = (s: NetWorthHistoryPoint) =>
		!gap && s.coverage !== "partial" && s.coverage !== "gap";
	const history = series.history.filter(valid);
	const delta = (
		label: string,
		date: string,
		s: NetWorthHistoryPoint,
	): PeriodDelta => {
		const has = valid(s) && s.coverage !== "close";
		return {
			label,
			date,
			netWorthMinor: valid(s) ? netWorth.netWorthMinor - s.netWorthMinor : null,
			assetsMinor: has ? netWorth.totalAssetsMinor - s.totalAssetsMinor : null,
			liabilitiesMinor: has
				? netWorth.totalLiabilitiesMinor - s.totalLiabilitiesMinor
				: null,
			investableMinor: has
				? netWorth.liquidNetWorthMinor - s.liquidNetWorthMinor
				: null,
		};
	};
	const thisMonth = cashflow.months[cashflow.months.length - 1];
	const lastMonth = cashflow.months[cashflow.months.length - 2];
	const first = history[0] ?? null;
	const yearAgo = valid(series.history[0]) ? series.history[0] : null;
	const growthDays = first ? daysBetween(first.date, today) : 0;
	return {
		baseCurrency: settings.baseCurrency,
		locale: settings.locale,
		today,
		netWorth,
		history,
		deltas: [
			delta("1 Tag", addDays(today, -1), dayAgo),
			delta("1 Woche", addDays(today, -7), weekAgo),
			delta("1 Monat", addMonths(today, -1), monthAgo),
			delta("Seit Jahresbeginn", yearStart, ytd),
		],
		yearAgo,
		change: {
			monthMinor: valid(monthAgo)
				? netWorth.netWorthMinor - monthAgo.netWorthMinor
				: null,
			yearMinor:
				yearAgo && !gap ? netWorth.netWorthMinor - yearAgo.netWorthMinor : null,
		},
		cagr: {
			netWorth:
				first && !gap
					? cagr(first.netWorthMinor, netWorth.netWorthMinor, growthDays)
					: null,
			investable:
				first && first.coverage !== "close" && !gap
					? cagr(
							first.liquidNetWorthMinor,
							netWorth.liquidNetWorthMinor,
							growthDays,
						)
					: null,
			sinceDate: first?.date ?? null,
		},
		holdings,
		accounts,
		thisMonth: thisMonth ?? null,
		lastMonth: lastMonth ?? null,
		cashflowMonths: cashflow.months,
		categories: cashflow.categories.slice(0, 6),
		forecast: {
			endBalanceMinor: forecast.endBalanceMinor,
			lowestPoint: forecast.lowestPoint,
			points: forecast.points.filter((_, i) => i % 3 === 0),
			openingBalanceMinor: forecast.openingBalanceMinor,
			horizonDays: forecast.horizonDays,
		},
		upcoming: upcoming.slice(0, 8),
		recent: recent.rows,
		unconverted: Array.from(
			new Set([
				...netWorth.unconvertedCurrencies,
				...cashflow.unconverted,
				...forecast.unconverted,
			]),
		),
	};
}
