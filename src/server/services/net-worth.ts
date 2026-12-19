import { and, asc, eq, inArray, lt } from "drizzle-orm";
import {
	addDays,
	addMonths,
	endOfMonth,
	monthRange,
	todayIso,
} from "@/domain/dates";
import {
	preferredSourceAccounts,
	scalableDepotLabels,
} from "@/domain/investment-source";
import {
	assetCategoryLabel,
	computeNetWorth,
	type NetWorthBreakdown,
	type NetWorthInput,
	valueAt,
} from "@/domain/net-worth";
import {
	assetRevaluationMinor,
	type GrowthPeriod,
	type GrowthWindow,
	growthWindow,
	netBrokerDepositsMinor,
} from "@/domain/progress";
import type { Coverage } from "@/domain/worth-history";
import { db } from "@/server/db";
import {
	accountBalances,
	accounts,
	assets,
	assetValuations,
	brokerDays,
	investmentSourceAccounts,
	investmentSourcePositions,
	investmentSourceTransactions,
	liabilities,
	liabilityBalances,
	receivableBalances,
	receivables,
	scalableMarketCloses,
	transactions,
	worthDays,
} from "@/server/db/schema";
import { getSettings, loadFxTable } from "./settings";

type Loaded = Awaited<ReturnType<typeof loadHistories>>;

async function loadHistories(
	userId: string,
	database: Pick<typeof db, "select"> = db,
	config?: {
		settings: Awaited<ReturnType<typeof getSettings>>;
		fx: Awaited<ReturnType<typeof loadFxTable>>;
	},
) {
	const [
		settings,
		fx,
		accountRows,
		balanceRows,
		assetRows,
		valuationRows,
		liabilityRows,
		liabilityBalanceRows,
		receivableRows,
		receivableBalanceRows,
		providerAccountRows,
		providerPositionRows,
		txRows,
	] = await Promise.all([
		config?.settings ?? getSettings(userId),
		config?.fx ?? loadFxTable(),
		database
			.select()
			.from(accounts)
			// Deactivating an account removes it from /accounts and from that
			// page's "Summe", and assets and receivables have always been dropped
			// from net worth the same way. Accounts were the exception: the money
			// vanished from one screen and stayed in the other, and the account's
			// own page still answered "Im Nettovermögen: Ja".
			.where(
				and(
					eq(accounts.userId, userId),
					eq(accounts.includeInNetWorth, true),
					eq(accounts.isActive, true),
				),
			),
		database
			.select({
				accountId: accountBalances.accountId,
				date: accountBalances.date,
				balanceMinor: accountBalances.balanceMinor,
			})
			.from(accountBalances)
			.innerJoin(accounts, eq(accounts.id, accountBalances.accountId))
			.where(eq(accounts.userId, userId))
			.orderBy(asc(accountBalances.date)),
		database.select().from(assets).where(eq(assets.userId, userId)),
		database
			.select({
				assetId: assetValuations.assetId,
				date: assetValuations.date,
				valueMinor: assetValuations.valueMinor,
			})
			.from(assetValuations)
			.innerJoin(assets, eq(assets.id, assetValuations.assetId))
			.where(eq(assets.userId, userId))
			.orderBy(asc(assetValuations.date)),
		database.select().from(liabilities).where(eq(liabilities.userId, userId)),
		database
			.select({
				liabilityId: liabilityBalances.liabilityId,
				date: liabilityBalances.date,
				balanceMinor: liabilityBalances.balanceMinor,
			})
			.from(liabilityBalances)
			.innerJoin(liabilities, eq(liabilities.id, liabilityBalances.liabilityId))
			.where(eq(liabilities.userId, userId))
			.orderBy(asc(liabilityBalances.date)),
		database
			.select()
			.from(receivables)
			.where(
				and(
					eq(receivables.userId, userId),
					eq(receivables.sourceStatus, "confirmed"),
				),
			),
		database
			.select({
				receivableId: receivableBalances.receivableId,
				date: receivableBalances.date,
				balanceMinor: receivableBalances.balanceMinor,
			})
			.from(receivableBalances)
			.innerJoin(
				receivables,
				eq(receivables.id, receivableBalances.receivableId),
			)
			.where(eq(receivables.userId, userId))
			.orderBy(asc(receivableBalances.date)),
		database
			.select()
			.from(investmentSourceAccounts)
			.where(eq(investmentSourceAccounts.userId, userId)),
		database
			.select()
			.from(investmentSourcePositions)
			.where(eq(investmentSourcePositions.userId, userId)),
		database
			.select({
				accountId: transactions.accountId,
				date: transactions.bookingDate,
				amountMinor: transactions.amountMinor,
			})
			.from(transactions)
			.where(
				and(eq(transactions.userId, userId), eq(transactions.status, "booked")),
			),
	]);
	const group = <T extends { [K in Key]: string }, Key extends keyof T>(
		rows: T[],
		key: Key,
	) => {
		const map = new Map<string, T[]>();
		for (const r of rows) {
			const list = map.get(r[key]) ?? [];
			list.push(r);
			map.set(r[key], list);
		}
		return map;
	};
	return {
		settings,
		fx,
		accountRows,
		balancesByAccount: group(balanceRows, "accountId"),
		txByAccount: group(txRows, "accountId"),
		assetRows,
		valuationsByAsset: group(valuationRows, "assetId"),
		liabilityRows,
		balancesByLiability: group(liabilityBalanceRows, "liabilityId"),
		receivableRows,
		balancesByReceivable: group(receivableBalanceRows, "receivableId"),
		providerAccountRows,
		providerPositionRows,
	};
}

/**
 * Account balance at a date: the closest observation, adjusted by the
 * transactions between that observation and the date. This lets a single
 * opening balance plus a transaction history yield a full balance curve.
 */
function accountBalanceAt(
	data: Loaded,
	account: Loaded["accountRows"][number],
	date: string,
): number {
	const recorded = data.balancesByAccount.get(account.id) ?? [];
	// A bank that could not report its balance leaves no observation; the row's
	// own balance and date are then the one anchor the bookings walk from.
	const observations = recorded.length
		? recorded
		: [
				{
					date: account.balanceAsOf ?? todayIso(),
					balanceMinor: account.currentBalanceMinor,
				},
			];
	const txs = data.txByAccount.get(account.id) ?? [];
	const before = valueAt(observations, date);
	if (before) {
		let v = before.balanceMinor;
		for (const t of txs)
			if (t.date > before.date && t.date <= date) v += t.amountMinor;
		return v;
	}
	// No observation before the date: walk back from the earliest one after it.
	const after = observations.find((o) => o.date > date);
	if (after) {
		let v = after.balanceMinor;
		for (const t of txs)
			if (t.date > date && t.date <= after.date) v -= t.amountMinor;
		return v;
	}
	return account.currentBalanceMinor;
}

/**
 * The first day an account is known to have held money: the earliest of the
 * day it was created, its first balance observation and its first booked
 * transaction (except for a wallet, see below). A bank connected today
 * arrives with months of bookings, and those months are reconstructed from
 * them, exactly as the account's own balance history is; counting the
 * account only from its creation day made every earlier month-end read as if
 * the money had not existed.
 */
function accountKnownFrom(
	data: Loaded,
	account: Loaded["accountRows"][number],
): string {
	let first = todayIso(account.createdAt);
	const observation = data.balancesByAccount.get(account.id)?.[0]?.date;
	if (observation && observation < first) first = observation;
	// A wallet's ledger is not complete: PayPal reports only its outgoing
	// payments over PSD2, never the funding coming in, so walking back from
	// today's balance over its bookings invents money that was never there.
	if (account.type === "wallet") return first;
	for (const t of data.txByAccount.get(account.id) ?? [])
		if (t.date < first) first = t.date;
	return first;
}

function snapshotAt(data: Loaded, date: string): NetWorthBreakdown {
	return computeNetWorth(snapshotInputAt(data, date));
}

/**
 * The exact input today's net worth is computed from, with the few facts a
 * reader of the individual holdings needs beside it. The desk sorts these
 * same holdings by how quickly they become money, so its totals reconcile
 * with the asset side of `currentNetWorth` by construction, not by a second
 * reading of the tables.
 */
export async function currentNetWorthInput(userId: string): Promise<{
	input: NetWorthInput;
	assetSyncSources: Map<string, string | null>;
	receivableDueDates: Map<string, string | null>;
}> {
	const data = await loadHistories(userId);
	return {
		input: snapshotInputAt(data, todayIso()),
		assetSyncSources: new Map(data.assetRows.map((a) => [a.id, a.syncSource])),
		receivableDueDates: new Map(
			data.receivableRows.map((r) => [r.id, r.dueDate]),
		),
	};
}

function snapshotInputAt(
	data: Loaded,
	date: string,
	today = todayIso(),
	knownFrom?: Map<string, string>,
): NetWorthInput {
	// Provider snapshots are current observations, not a reconstructed historical
	// price series. Do not back-cast today's broker valuation into prior months.
	const providerAccounts =
		date === today
			? (() => {
					const eligible = preferredSourceAccounts(
						data.providerAccountRows.filter((a) => a.provider === "scalable"),
						(accountId) =>
							data.providerPositionRows.some(
								(p) => p.accountId === accountId && p.valueMinor !== null,
							),
						(accountId) =>
							data.providerPositionRows.some((p) => p.accountId === accountId),
					);
					const labels = scalableDepotLabels(eligible);
					return eligible.map((a) => ({
						id: a.id,
						provider: "Scalable Capital",
						label: labels.get(a.id),
						method: a.method,
						linkedAccountId: a.linkedAccountId,
						currency: a.currency,
						cashBalanceMinor: a.cashBalanceMinor,
						cashValuationAt: a.cashValuationAt?.toISOString() ?? null,
						portfolioValueMinor: a.portfolioValueMinor,
						portfolioValuationAt: a.portfolioValuationAt?.toISOString() ?? null,
						holdings: data.providerPositionRows
							.filter((p) => p.accountId === a.id)
							.map((p) => ({
								id: p.id,
								name: p.instrumentName,
								isin: p.isin,
								valueMinor: p.valueMinor,
								currency: p.currency,
								valuationAt: p.valuationAt?.toISOString() ?? null,
								confidence: (p.verification === "inferred"
									? "estimated"
									: "provider_reported") as "estimated" | "provider_reported",
							})),
					}));
				})()
			: [];
	return {
		date,
		baseCurrency: data.settings.baseCurrency,
		fx: data.fx,
		accounts: data.accountRows
			.filter(
				(a) => (knownFrom?.get(a.id) ?? accountKnownFrom(data, a)) <= date,
			)
			.map((a) => ({
				id: a.id,
				name: a.name,
				type: a.type,
				currency: a.currency,
				balanceMinor: accountBalanceAt(data, a, date),
				includeInNetWorth: a.includeInNetWorth,
			})),
		// Hand-entered securities were removed in 0.59.0; the broker depot
		// arrives as `providerAccounts`.
		positions: [],
		providerAccounts,
		assets: data.assetRows
			.filter(
				(a) =>
					(!a.disposedAt || a.disposedAt > date) &&
					(a.isActive || (a.disposedAt && a.disposedAt > date)),
			)
			.flatMap((a) => {
				const v = valueAt(data.valuationsByAsset.get(a.id) ?? [], date);
				return v
					? [
							{
								id: a.id,
								name: a.name,
								category: a.category,
								currency: a.currency,
								valueMinor: v.valueMinor,
								acquisitionCostMinor: a.acquisitionCostMinor,
							},
						]
					: [];
			}),
		receivables: data.receivableRows
			.filter(
				(receivable) =>
					receivable.isActive ||
					(receivable.settledAt !== null && receivable.settledAt > date),
			)
			.flatMap((receivable) => {
				const balance = valueAt(
					data.balancesByReceivable.get(receivable.id) ?? [],
					date,
				);
				return balance
					? [
							{
								id: receivable.id,
								name: receivable.name,
								debtorName: receivable.debtorName,
								currency: receivable.currency,
								balanceMinor: balance.balanceMinor,
							},
						]
					: [];
			}),
		liabilities: data.liabilityRows
			// An inactive liability is over by today whatever its end date says:
			// a closed loan once kept its contractual term end, years ahead.
			.filter(
				(l) => l.isActive || (l.endDate && l.endDate > date && date < today),
			)
			.flatMap((l) => {
				const v = valueAt(data.balancesByLiability.get(l.id) ?? [], date);
				return v
					? [
							{
								id: l.id,
								name: l.name,
								type: l.type,
								currency: l.currency,
								balanceMinor: v.balanceMinor,
								linkedAccountId: l.linkedAccountId,
							},
						]
					: [];
			}),
	};
}

export async function currentNetWorth(
	userId: string,
): Promise<NetWorthBreakdown> {
	return snapshotAt(await loadHistories(userId), todayIso());
}

export async function captureWorthDay(userId: string) {
	const [settings, fx] = await Promise.all([
		getSettings(userId),
		loadFxTable(),
	]);
	await db.transaction(
		async (tx) => {
			const observedAt = new Date();
			const date = todayIso(observedAt);
			const data = await loadHistories(userId, tx, { settings, fx });
			const snapshot = snapshotAt(data, date);
			if (
				snapshot.unconvertedCurrencies.length ||
				todayIso() !== date ||
				snapshot.providerBreakdown.some(
					(p) =>
						!data.providerAccountRows.some(
							(a) =>
								a.id === p.accountId &&
								a.cashBalanceMinor !== null &&
								a.portfolioValueMinor !== null,
						),
				)
			)
				return;
			await tx
				.insert(worthDays)
				.values({ userId, date, observedAt, snapshot })
				.onConflictDoUpdate({
					target: [worthDays.userId, worthDays.date],
					set: { observedAt, snapshot },
					setWhere: lt(worthDays.observedAt, observedAt),
				});
		},
		{ isolationLevel: "repeatable read" },
	);
}

type Dated = NetWorthBreakdown & { coverage: Coverage };
export type NetWorthHistoryPoint = Pick<
	Dated,
	| "date"
	| "coverage"
	| "netWorthMinor"
	| "totalAssetsMinor"
	| "totalLiabilitiesMinor"
	| "liquidNetWorthMinor"
	| "cashMinor"
	| "investmentsMinor"
	| "physicalMinor"
	| "receivablesMinor"
>;
function point({
	date,
	coverage,
	netWorthMinor,
	totalAssetsMinor,
	totalLiabilitiesMinor,
	liquidNetWorthMinor,
	cashMinor,
	investmentsMinor,
	physicalMinor,
	receivablesMinor,
}: NetWorthHistoryPoint): NetWorthHistoryPoint {
	return {
		date,
		coverage,
		netWorthMinor,
		totalAssetsMinor,
		totalLiabilitiesMinor,
		liquidNetWorthMinor,
		cashMinor,
		investmentsMinor,
		physicalMinor,
		receivablesMinor,
	};
}

async function timeline(userId: string, data: Loaded) {
	const today = todayIso();
	const currentInput = snapshotInputAt(data, today);
	const current = computeNetWorth(currentInput);
	const sources = currentInput.providerAccounts ?? [];
	const [saved, balances, closes] = await Promise.all([
		db.select().from(worthDays).where(eq(worthDays.userId, userId)),
		db.select().from(brokerDays).where(eq(brokerDays.userId, userId)),
		db
			.select({
				date: scalableMarketCloses.date,
				currency: scalableMarketCloses.currency,
				net: scalableMarketCloses.confirmedNetWorthMinor,
			})
			.from(scalableMarketCloses)
			.where(eq(scalableMarketCloses.userId, userId)),
	]);
	const actual = new Map(saved.map((s) => [s.date, s.snapshot]));
	const broker = new Map(balances.map((b) => [`${b.accountId}/${b.date}`, b]));
	const confirmed = new Map(
		closes
			.filter((c) => c.currency === current.baseCurrency)
			.map((c) => [c.date, c.net]),
	);
	const knownFrom = new Map(
		data.accountRows.map((a) => [a.id, accountKnownFrom(data, a)]),
	);
	function at(date: string): Dated {
		if (date === today)
			return {
				...current,
				coverage: current.unconvertedCurrencies.length ? "gap" : "actual",
			};
		const stored = actual.get(date);
		if (
			stored &&
			stored.baseCurrency === current.baseCurrency &&
			stored.providerBreakdown.length === sources.length &&
			sources.every((a) =>
				stored.providerBreakdown.some((b) => b.accountId === a.id),
			)
		)
			return { ...stored, coverage: "actual" };
		const input = snapshotInputAt(data, date, today, knownFrom);
		let combined = false;
		let missing = false;
		const providers = sources.flatMap((a) => {
			const day = broker.get(`${a.id}/${date}`);
			if (!day) {
				missing = true;
				return [];
			}
			if (day.cashMinor === null) combined = true;
			return [
				{
					...a,
					currency: day.currency,
					cashBalanceMinor: day.cashMinor,
					portfolioValueMinor: day.portfolioMinor,
					cashValuationAt: null,
					portfolioValuationAt: null,
					holdings: [],
				},
			];
		});
		const snapshot = computeNetWorth({ ...input, providerAccounts: providers });
		const known =
			input.accounts.length ||
			input.assets.length ||
			input.receivables?.length ||
			input.liabilities.length ||
			providers.length;
		if (missing || !known || snapshot.unconvertedCurrencies.length) {
			const net = confirmed.get(date);
			if (net !== undefined && sources.length)
				return { ...snapshot, netWorthMinor: net, coverage: "close" };
			return {
				...snapshot,
				coverage:
					missing &&
					known &&
					(!brokerStart || date < brokerStart) &&
					!snapshot.unconvertedCurrencies.length
						? "partial"
						: "gap",
			};
		}
		return { ...snapshot, coverage: combined ? "combined" : "reconstructed" };
	}
	// Include saved balances in the coverage window even when a later chart is shorter.
	const brokerStart = sources
		.map(
			(a) =>
				[
					...balances.filter((b) => b.accountId === a.id).map((b) => b.date),
					...saved
						.filter(
							(s) =>
								s.snapshot.baseCurrency === current.baseCurrency &&
								s.snapshot.providerBreakdown.some((p) => p.accountId === a.id),
						)
						.map((s) => s.date),
				].sort()[0],
		)
		.filter(Boolean)
		.sort()
		.at(-1);
	return { at, today, current, brokerStart };
}

export type HistoryInterval = "daily" | "monthly" | "quarterly" | "yearly";
export async function comparableHistory(
	userId: string,
	months: number,
	interval: HistoryInterval = "monthly",
	extra: string[] = [],
) {
	const { today, current, at, brokerStart } = await timeline(
		userId,
		await loadHistories(userId),
	);
	const start = addMonths(today, -months);
	const dates: string[] = [];
	if (interval === "daily") {
		for (let date = start; date < today; date = addDays(date, 1))
			dates.push(date);
	} else {
		const stride =
			interval === "yearly" ? 12 : interval === "quarterly" ? 3 : 1;
		dates.push(start);
		for (const m of monthRange(start, today)) {
			const end = endOfMonth(`${m}-01`);
			if (end > start && end < today && Number(m.slice(5)) % stride === 0)
				dates.push(end);
		}
	}
	if (
		brokerStart &&
		brokerStart > start &&
		brokerStart < today &&
		!dates.includes(brokerStart)
	) {
		dates.push(brokerStart);
		dates.sort();
	}
	dates.push(today);
	const missingCurrencies = new Set<string>();
	const history = dates.map((date) => {
		const s = at(date);
		for (const c of s.unconvertedCurrencies) missingCurrencies.add(c);
		return point(s);
	});
	return {
		current,
		history,
		unconverted: [...missingCurrencies],
		extra: extra.map((date) => point(at(date))),
	};
}

export async function netWorthHistory(
	userId: string,
	months = 24,
	interval: HistoryInterval = "monthly",
) {
	return (await comparableHistory(userId, months, interval)).history
		.filter((p) => p.coverage !== "gap")
		.map(publicHistory);
}

export async function netWorthAt(userId: string, date: string) {
	return (await timeline(userId, await loadHistories(userId))).at(date);
}

export type Holding = {
	key: string;
	label: string;
	amountMinor: number;
	group: string;
	kind:
		| "account"
		| "provider_cash"
		| "provider_position"
		| "asset"
		| "receivable";
};
export type HoldingsBreakdown = {
	date: string;
	baseCurrency: string;
	leaves: Holding[];
	groups: { key: string; label: string }[];
	netWorthMinor: number;
	totalLiabilitiesMinor: number;
};

/** Every holding valued in the base currency today, grouped by asset class. */
export async function holdingsBreakdown(
	userId: string,
): Promise<HoldingsBreakdown> {
	const data = await loadHistories(userId);
	const today = todayIso();
	const snapshot = snapshotAt(data, today);
	const conv = (amount: number, currency: string) => {
		const r = data.fx.convert(
			amount,
			currency,
			data.settings.baseCurrency,
			today,
		);
		return r.missing ? 0 : r.amountMinor;
	};
	const leaves: Holding[] = [];
	const selectedSourceIds = new Set(
		snapshot.providerBreakdown.map((a) => a.accountId),
	);
	const linkedSourceAccounts = new Set(
		data.providerAccountRows
			.filter((a) => selectedSourceIds.has(a.id) && a.linkedAccountId)
			.map((a) => a.linkedAccountId),
	);
	for (const a of data.accountRows) {
		if (linkedSourceAccounts.has(a.id)) continue;
		const v = conv(accountBalanceAt(data, a, today), a.currency);
		if (v <= 0) continue;
		const group = a.type === "investment" ? "investments" : "cash";
		leaves.push({
			key: `acc-${a.id}`,
			label: a.name,
			amountMinor: v,
			group,
			kind: "account",
		});
	}
	for (const source of snapshot.providerBreakdown) {
		const label = source.label ?? source.provider;
		if (source.cashMinor > 0)
			leaves.push({
				key: `source-cash-${source.accountId}`,
				label: `Guthaben (${label})`,
				amountMinor: source.cashMinor,
				group: "cash",
				kind: "provider_cash",
			});
		for (const p of data.providerPositionRows.filter(
			(p) => p.accountId === source.accountId && p.valueMinor !== null,
		)) {
			const amountMinor = conv(p.valueMinor as number, p.currency);
			if (amountMinor > 0)
				leaves.push({
					key: `source-pos-${p.id}`,
					label:
						snapshot.providerBreakdown.length > 1
							? `${p.instrumentName} (${label})`
							: p.instrumentName,
					amountMinor,
					group: "investments",
					kind: "provider_position",
				});
		}
		// The provider's depot total can hold value no holding row carries,
		// such as Scalable's crypto subtotal. Net worth counts the total, so the
		// holdings show the rest as one leaf rather than inventing positions;
		// without it the Sankey fell short of the net worth beside it.
		if (source.unallocatedMinor > 0) {
			const row = data.providerAccountRows.find(
				(a) => a.id === source.accountId,
			);
			const crypto =
				row?.cryptoValueMinor !== null &&
				row?.cryptoValueMinor !== undefined &&
				conv(row.cryptoValueMinor, row.currency) === source.unallocatedMinor;
			leaves.push({
				key: `source-rest-${source.accountId}`,
				label: crypto ? `Krypto (${label})` : `Ohne Einzelposition (${label})`,
				amountMinor: source.unallocatedMinor,
				group: "investments",
				kind: "provider_position",
			});
		}
	}
	let inventoryMinor = 0;
	for (const a of data.assetRows) {
		if (!a.isActive) continue;
		const v = valueAt(data.valuationsByAsset.get(a.id) ?? [], today);
		if (!v) continue;
		const amountMinor = conv(v.valueMinor, a.currency);
		if (a.category === "inventory") {
			inventoryMinor += amountMinor;
			continue;
		}
		leaves.push({
			key: `asset-${a.id}`,
			label: a.name,
			amountMinor,
			group: a.category,
			kind: "asset",
		});
	}
	if (inventoryMinor > 0) {
		leaves.push({
			key: "asset-inventory",
			label: "Remise Verkaufsbestand",
			amountMinor: inventoryMinor,
			group: "inventory",
			kind: "asset",
		});
	}
	for (const receivable of data.receivableRows) {
		if (!receivable.isActive) continue;
		const balance = valueAt(
			data.balancesByReceivable.get(receivable.id) ?? [],
			today,
		);
		if (!balance || balance.balanceMinor <= 0) continue;
		leaves.push({
			key: `receivable-${receivable.id}`,
			label: `${receivable.debtorName}: ${receivable.name}`,
			amountMinor: conv(balance.balanceMinor, receivable.currency),
			group: "receivables",
			kind: "receivable",
		});
	}
	const groups = [
		{ key: "cash", label: "Liquide Mittel" },
		{ key: "investments", label: "Wertpapiere" },
		{ key: "receivables", label: "Forderungen" },
		...Array.from(new Set(data.assetRows.map((a) => a.category))).map((c) => ({
			key: c,
			label: assetCategoryLabel(c),
		})),
	].filter((g) => leaves.some((l) => l.group === g.key));
	return {
		date: today,
		baseCurrency: data.settings.baseCurrency,
		leaves,
		groups,
		netWorthMinor: snapshot.netWorthMinor,
		totalLiabilitiesMinor: snapshot.totalLiabilitiesMinor,
	};
}

export type GrowthFacts = {
	baseCurrency: string;
	window: GrowthWindow;
	/** Net worth without the broker depot, on the history's own basis. */
	startNetWorthMinor: number;
	endNetWorthMinor: number;
	revaluationMinor: number;
	depot: {
		startMinor: number | null;
		endMinor: number | null;
		netDepositsMinor: number;
	} | null;
};

export async function growthFacts(
	userId: string,
	period: GrowthPeriod,
): Promise<GrowthFacts | null> {
	const data = await loadHistories(userId);
	const today = todayIso();
	const { at, brokerStart } = await timeline(userId, data);
	const known = [
		brokerStart,
		...data.accountRows.map((account) => accountKnownFrom(data, account)),
		...[...data.valuationsByAsset.values()].map((rows) => rows[0]?.date),
	].filter((date): date is string => Boolean(date));
	const dataFrom = known.length
		? known.reduce((a, b) => (a < b ? a : b))
		: null;
	const window = growthWindow(
		period,
		today,
		brokerStart && dataFrom && brokerStart > dataFrom ? brokerStart : dataFrom,
	);
	if (!window) return null;

	const inputAt = (date: string) => snapshotInputAt(data, date);

	const start = at(window.startDate);
	const end = at(window.endDate);
	if (
		[start, end].some(
			(s) =>
				s.coverage === "gap" ||
				s.coverage === "partial" ||
				s.coverage === "close",
		)
	)
		return null;
	const depotValue = (s: Dated) =>
		s.providerBreakdown.reduce((sum, p) => sum + p.totalMinor, 0);
	const startInput = inputAt(window.startDate);
	const endInput = inputAt(window.endDate);
	const base = data.settings.baseCurrency;
	const conv = (amount: number, currency: string, date: string) => {
		const r = data.fx.convert(amount, currency, base, date);
		return r.missing ? 0 : r.amountMinor;
	};
	const startAssets = new Set(startInput.assets.map((a) => a.id));
	const endAssets = new Set(endInput.assets.map((a) => a.id));
	const revaluationMinor = assetRevaluationMinor(
		data.assetRows.map((asset) => ({
			valuations: (data.valuationsByAsset.get(asset.id) ?? []).map((row) => ({
				date: row.date,
				valueMinor: conv(row.valueMinor, asset.currency, row.date),
			})),
			countedAtStart: startAssets.has(asset.id),
			countedAtEnd: endAssets.has(asset.id),
			disposedAt: asset.disposedAt,
		})),
		window.startDate,
		window.endDate,
	);

	// The depot counted today; the same selection `currentNetWorth` uses.
	const depotIds = (inputAt(today).providerAccounts ?? []).map((a) => a.id);
	let depot: GrowthFacts["depot"] = null;
	if (depotIds.length) {
		const activity = (
			await db
				.select({
					occurredAt: investmentSourceTransactions.occurredAt,
					kind: investmentSourceTransactions.kind,
					status: investmentSourceTransactions.status,
					amountMinor: investmentSourceTransactions.amountMinor,
					currency: investmentSourceTransactions.currency,
				})
				.from(investmentSourceTransactions)
				.where(
					and(
						eq(investmentSourceTransactions.userId, userId),
						inArray(investmentSourceTransactions.accountId, depotIds),
					),
				)
		).map((row) => {
			const date = todayIso(row.occurredAt);
			return {
				date,
				kind: row.kind,
				status: row.status,
				amountMinor: conv(row.amountMinor, row.currency, date),
			};
		});
		depot = {
			startMinor: depotValue(start),
			endMinor: depotValue(end),
			netDepositsMinor: netBrokerDepositsMinor(
				activity,
				window.cashflowFrom,
				window.endDate,
			),
		};
	}

	return {
		baseCurrency: base,
		window,
		startNetWorthMinor: start.netWorthMinor - depotValue(start),
		endNetWorthMinor: end.netWorthMinor - depotValue(end),
		revaluationMinor,
		depot,
	};
}

// A combined broker valuation supports the total, never an inferred split.
export function publicHistory(row: NetWorthHistoryPoint) {
	if (row.coverage === "close")
		return {
			cashMinor: null,
			date: row.date,
			coverage: row.coverage,
			netWorthMinor: row.netWorthMinor,
		};
	if (row.coverage === "gap")
		return { date: row.date, coverage: row.coverage, cashMinor: null };
	if (row.coverage === "combined")
		return { ...point(row), cashMinor: null, investmentsMinor: null };
	return row;
}
