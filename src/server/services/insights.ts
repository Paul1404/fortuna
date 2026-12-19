import { daysBetween, todayIso } from "@/domain/dates";
import * as accountsSvc from "./accounts";
import * as assetsSvc from "./assets";
import * as contractsSvc from "./contracts";
import * as liabilitiesSvc from "./liabilities";
import { comparableHistory } from "./net-worth";
import * as receivablesSvc from "./receivables";
import { getSettings, loadFxTable } from "./settings";

type RecapMetric =
	| "net_worth"
	| "assets"
	| "investable"
	| "cash"
	| "liabilities";

export async function recapReport(
	userId: string,
	input: {
		metric: RecapMetric;
		interval: "daily" | "monthly" | "quarterly" | "yearly";
		months: number;
		mode: "totals" | "change";
	},
) {
	const { history, current, unconverted } = await comparableHistory(
		userId,
		input.months,
		input.interval,
	);
	const value = (row: (typeof history)[number]) =>
		({
			net_worth: row.netWorthMinor,
			assets: row.totalAssetsMinor,
			investable: row.liquidNetWorthMinor,
			cash: row.cashMinor,
			liabilities: row.totalLiabilitiesMinor,
		})[input.metric];
	const sampled = history.filter(
		(row) =>
			row.coverage !== "gap" &&
			(row.coverage !== "close" || input.metric === "net_worth") &&
			(row.coverage !== "combined" || input.metric !== "cash"),
	);
	const included = new Set(sampled);
	const first = sampled.find((p) => p.coverage !== "partial");
	const oldest = first?.date ?? null;
	const points = history.flatMap((row, index) => {
		if (!included.has(row)) return [];
		const previous = history[index - 1];
		const connected =
			previous &&
			included.has(previous) &&
			(row.coverage === "partial") === (previous.coverage === "partial");
		if (input.mode === "change" && !connected) return [];
		return [
			{
				date: row.date,
				valueMinor:
					input.mode === "change" ? value(row) - value(previous) : value(row),
				coverage: row.coverage,
				breakBefore:
					!connected ||
					(input.mode === "change" &&
						(!included.has(history[index - 2]) ||
							(history[index - 2].coverage === "partial") !==
								(previous.coverage === "partial"))),
			},
		];
	});
	const last = sampled.at(-1);
	const delta =
		first && last && first !== last && last.date === current.date
			? value(last) - value(first)
			: null;
	const historyDays = oldest ? daysBetween(oldest, current.date) : 0;
	return {
		...input,
		baseCurrency: current.baseCurrency,
		points,
		current,
		delta,
		unconverted,
		missingSplit:
			input.metric === "cash" && history.some((p) => p.coverage === "combined"),
		providerHistoryGap:
			sampled.some((p) => p.coverage === "partial") ||
			history.some(
				(p, i) =>
					i > 0 && p.coverage === "gap" && history[i - 1].coverage !== "gap",
			),
		coveredFrom: oldest,
		coveredMonths: new Set(
			sampled
				.filter((p) => p.coverage !== "partial")
				.map((p) => p.date.slice(0, 7)),
		).size,
		maturity: {
			historyDays,
			chartReady: points.length > 0,
			growthReady: historyDays >= 30,
		},
	};
}

function freshness(date: string | null, today: string) {
	if (!date) return { score: 0, state: "missing" as const, ageDays: null };
	const ageDays = Math.max(0, daysBetween(date, today));
	return {
		ageDays,
		score: ageDays <= 7 ? 100 : ageDays <= 30 ? 75 : ageDays <= 90 ? 40 : 10,
		state:
			ageDays <= 7
				? ("current" as const)
				: ageDays <= 30
					? ("aging" as const)
					: ("stale" as const),
	};
}

export async function dataQuality(userId: string) {
	const today = todayIso();
	const [accounts, assets, liabilities, receivables, contracts] =
		await Promise.all([
			accountsSvc.listAccounts(userId),
			assetsSvc.listAssets(userId),
			liabilitiesSvc.listLiabilities(userId),
			receivablesSvc
				.listReceivables(userId)
				.then((rows) => rows.filter((row) => row.sourceStatus === "confirmed")),
			contractsSvc.listContracts(userId),
		]);
	const [settings, rates] = await Promise.all([
		getSettings(userId),
		loadFxTable(),
	]);
	const entries = [
		...accounts.map((item) => ({
			id: item.id,
			kind: "account" as const,
			name: item.name,
			...freshness(item.balanceAsOf, today),
		})),
		...assets.map((item) => ({
			id: item.id,
			kind: "asset" as const,
			name: item.name,
			...freshness(item.valuationDate, today),
		})),
		...liabilities.map((item) => ({
			id: item.id,
			kind: "liability" as const,
			name: item.name,
			// A card linked to its account is as fresh as that account; its own
			// date is the day it was created and nothing can move it.
			...freshness(item.owedAsOf, today),
		})),
		...receivables.map((item) => ({
			id: item.id,
			kind: "receivable" as const,
			name: item.name,
			...freshness(item.balanceAsOf, today),
		})),
		...[
			...new Set(
				[...accounts, ...assets, ...liabilities, ...receivables]
					.map((item) => item.currency)
					.filter((currency) => currency !== settings.baseCurrency),
			),
		].map((currency) => ({
			id: `fx:${currency}`,
			kind: "fxRate" as const,
			name: `Wechselkurs ${currency} → ${settings.baseCurrency}`,
			...freshness(
				rates.observation(currency, settings.baseCurrency, today)?.date ?? null,
				today,
			),
		})),
	];
	const sourceScore = entries.length
		? Math.round(
				entries.reduce((sum, entry) => sum + entry.score, 0) / entries.length,
			)
		: 100;
	const contractScore = contracts.length
		? Math.round(
				contracts.reduce((sum, contract) => sum + contract.completeness, 0) /
					contracts.length,
			)
		: 100;
	return {
		score: Math.round(sourceScore * 0.75 + contractScore * 0.25),
		sourceScore,
		contractScore,
		current: entries.filter((entry) => entry.state === "current").length,
		aging: entries.filter((entry) => entry.state === "aging").length,
		stale: entries.filter((entry) => entry.state === "stale").length,
		missing: entries.filter((entry) => entry.state === "missing").length,
		entries: entries.sort((left, right) => left.score - right.score),
		contracts: contracts
			.filter((contract) => contract.completeness < 100)
			.map((contract) => ({
				id: contract.id,
				name: contract.name,
				completeness: contract.completeness,
				missingFields: contract.missingFields,
			})),
	};
}
