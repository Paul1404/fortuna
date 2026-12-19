import { describe, expect, it } from "vitest";
import { MIN_ORDER_MINOR, MIN_TRANSFER_MINOR } from "@/domain/capital-advice";
import {
	composeDeskTasks,
	type DeskInputs,
	filedSummary,
	investmentOpportunity,
	liquidityStructure,
	orderTasks,
	transferSource,
} from "@/domain/desk";
import type { DeskTask } from "@/domain/desk-contract";
import { FxTable } from "@/domain/fx";
import { formatMoney } from "@/domain/money";
import { computeNetWorth, type NetWorthInput } from "@/domain/net-worth";

const eur = (minor: number) => formatMoney(minor, "EUR");

const fx = new FxTable([
	{ date: "2026-01-01", base: "EUR", quote: "USD", rate: 1.25 },
]);

function balanceSheet(): NetWorthInput {
	return {
		date: "2026-09-26",
		baseCurrency: "EUR",
		fx,
		accounts: [
			{
				id: "giro",
				name: "Girokonto",
				type: "current",
				currency: "EUR",
				balanceMinor: 1_200_000,
				includeInNetWorth: true,
			},
			{
				id: "tagesgeld",
				name: "Tagesgeld",
				type: "savings",
				currency: "EUR",
				balanceMinor: 2_000_000,
				includeInNetWorth: true,
			},
			{
				id: "paypal",
				name: "PayPal",
				type: "wallet",
				currency: "EUR",
				balanceMinor: 5_000,
				includeInNetWorth: true,
			},
			{
				id: "usd",
				name: "Dollar-Bargeld",
				type: "cash",
				currency: "USD",
				balanceMinor: 12_500,
				includeInNetWorth: true,
			},
			{
				id: "card",
				name: "Kreditkarte",
				type: "credit_card",
				currency: "EUR",
				balanceMinor: -80_000,
				includeInNetWorth: true,
			},
			{
				id: "mpe",
				name: "MPE Private Equity",
				type: "investment",
				currency: "EUR",
				balanceMinor: 3_000_000,
				includeInNetWorth: true,
			},
			{
				id: "insurance",
				name: "Rentenversicherung",
				type: "investment",
				currency: "EUR",
				balanceMinor: 1_500_000,
				includeInNetWorth: true,
			},
			{
				id: "mirrored",
				name: "Scalable (manuell)",
				type: "investment",
				currency: "EUR",
				balanceMinor: 9_999_999,
				includeInNetWorth: true,
			},
			{
				id: "hidden",
				name: "Ausgeblendet",
				type: "current",
				currency: "EUR",
				balanceMinor: 999_999,
				includeInNetWorth: false,
			},
		],
		positions: [],
		providerAccounts: [
			{
				id: "scalable",
				provider: "Scalable Capital",
				method: "cli",
				linkedAccountId: "mirrored",
				currency: "EUR",
				cashBalanceMinor: 400_000,
				cashValuationAt: "2026-09-26T10:00:00Z",
				portfolioValueMinor: 5_000_000,
				portfolioValuationAt: "2026-09-26T10:00:00Z",
				holdings: [
					{
						id: "etf",
						name: "ETF",
						isin: "DE0000000000",
						valueMinor: 4_500_000,
						currency: "EUR",
						valuationAt: null,
						confidence: "provider_reported",
					},
				],
			},
		],
		assets: [
			{
				id: "car",
				name: "Auto",
				category: "vehicle",
				currency: "EUR",
				valueMinor: 1_800_000,
				acquisitionCostMinor: null,
			},
			{
				id: "watch-1",
				name: "Uhr aus der Remise",
				category: "inventory",
				currency: "EUR",
				valueMinor: 250_000,
				acquisitionCostMinor: null,
			},
			{
				id: "stake",
				name: "Beteiligung GmbH",
				category: "private_investment",
				currency: "EUR",
				valueMinor: 700_000,
				acquisitionCostMinor: null,
			},
		],
		receivables: [
			{
				id: "loan-to-max",
				name: "Darlehen",
				debtorName: "Max",
				currency: "EUR",
				balanceMinor: 300_000,
			},
		],
		liabilities: [
			{
				id: "card-liability",
				name: "Kreditkarte",
				type: "credit_card",
				currency: "EUR",
				balanceMinor: 80_000,
				linkedAccountId: "card",
			},
		],
	};
}

const contracts = [
	{
		id: "c-insurance",
		name: "Rentenversicherung Vertrag",
		accountId: "insurance",
		status: "active" as const,
		startDate: "2015-01-01",
		endDate: "2040-12-31",
		cancellationDate: null,
		renewalDate: null,
		noticePeriodDays: null,
	},
];

function structure(netWorth = balanceSheet()) {
	return liquidityStructure({
		netWorth,
		contracts,
		assetSyncSources: new Map([["watch-1", "remise"]]),
		receivableDueDates: new Map([["loan-to-max", "2027-03-01"]]),
	});
}

describe("liquidity structure", () => {
	it("reconciles with the asset side of net worth", () => {
		const result = structure();
		const sum = Object.values(result.totals).reduce((a, b) => a + b, 0);
		expect(sum).toBe(computeNetWorth(balanceSheet()).totalAssetsMinor);
		expect(result.items.reduce((a, item) => a + item.valueMinor, 0)).toBe(sum);
	});

	it("puts bank accounts in now, never nets the card debt against them", () => {
		const now = structure().items.filter((item) => item.tier === "now");
		expect(now.map((item) => item.id).sort()).toEqual([
			"account:giro",
			"account:paypal",
			"account:tagesgeld",
			"account:usd",
			"depot-cash:scalable",
		]);
		// The dollar cash is converted exactly as net worth converts it.
		expect(now.find((item) => item.id === "account:usd")?.valueMinor).toBe(
			10_000,
		);
		expect(structure().totals.now).toBe(
			1_200_000 + 2_000_000 + 5_000 + 10_000 + 400_000,
		);
	});

	it.each([
		[0, 0, 5_000_000],
		[6_000_000, 5_000_000, 0],
	])(
		"bounds exchange value for holdings worth %i",
		(value, exchange, otherDepot) => {
			const nw = balanceSheet();
			const depot = nw.providerAccounts?.[0];
			if (!depot) throw new Error("Missing test depot");
			if (!value) depot.holdings = [];
			else depot.holdings[0].valueMinor = value;
			const result = structure(nw);
			expect(result.totals).toMatchObject({ exchange, otherDepot });
			expect(result.items.reduce((sum, item) => sum + item.valueMinor, 0)).toBe(
				computeNetWorth(nw).totalAssetsMinor,
			);
		},
	);

	it("separates broker cash, securities and the unallocated portfolio remainder", () => {
		expect(structure().totals).toMatchObject({
			exchange: 4_500_000,
			otherDepot: 500_000,
		});
		// The manual account mirrored by the broker snapshot is not counted twice.
		expect(
			structure().items.some((item) => item.id === "account:mirrored"),
		).toBe(false);
	});

	it("locks investment accounts until their contract ends", () => {
		const items = structure().items;
		const insurance = items.find((item) => item.id === "account:insurance");
		expect(insurance).toMatchObject({
			tier: "locked",
			availableFrom: "2040-12-31",
		});
		expect(insurance?.note).toContain("31.12.2040");
		const mpe = items.find((item) => item.id === "account:mpe");
		expect(mpe).toMatchObject({ tier: "locked", availableFrom: null });
		expect(mpe?.note).toBe("Kein Vertrag mit Laufzeitende verknüpft");
	});

	it("says an ended contract is over rather than inventing a date", () => {
		const result = liquidityStructure({
			netWorth: balanceSheet(),
			contracts: [{ ...contracts[0], endDate: "2026-06-30" }],
			assetSyncSources: new Map(),
			receivableDueDates: new Map(),
		});
		const insurance = result.items.find(
			(item) => item.id === "account:insurance",
		);
		expect(insurance?.availableFrom).toBe("2026-06-30");
		expect(insurance?.note).toContain("beendet");
	});

	it("waits for receivables and private stakes, sells things", () => {
		const items = structure().items;
		expect(
			items.find((item) => item.id === "receivable:loan-to-max"),
		).toMatchObject({ tier: "locked", availableFrom: "2027-03-01" });
		expect(items.find((item) => item.id === "asset:stake")?.tier).toBe(
			"locked",
		);
		const sellable = items.filter((item) => item.tier === "sellable");
		expect(sellable.map((item) => item.id)).toEqual([
			"asset:car",
			"asset:watch-1",
		]);
		expect(sellable[1].note).toBe("Im Remise-Bestand");
	});

	it("orders tiers from now to sellable", () => {
		const tiers = structure().items.map((item) => item.tier);
		const order = ["now", "exchange", "otherDepot", "locked", "sellable"];
		expect(
			[...tiers].sort((a, b) => order.indexOf(a) - order.indexOf(b)),
		).toEqual(tiers);
	});
});

describe("transfer source", () => {
	it("is the base-currency bank account holding the most", () => {
		expect(transferSource(balanceSheet().accounts, "EUR")).toEqual({
			id: "tagesgeld",
			name: "Tagesgeld",
			balanceMinor: 2_000_000,
		});
	});
});

function inputs(overrides: Partial<DeskInputs> = {}): DeskInputs {
	return {
		today: "2026-09-26",
		baseCurrency: "EUR",
		bookings: { open: 0, withProposal: 0, amountMinor: 0 },
		observations: [],
		quality: [],
		...overrides,
	};
}

describe("desk tasks", () => {
	it("is empty when there is nothing to do", () => {
		expect(composeDeskTasks(inputs())).toEqual([]);
	});

	it("asks for the bookings the owner still has to decide", () => {
		const [task] = composeDeskTasks(
			inputs({ bookings: { open: 7, withProposal: 3, amountMinor: 31_240 } }),
		);
		expect(task).toMatchObject({
			key: "review_bookings",
			severity: "review",
			title: "7 Buchungen ohne Kategorie",
			amountMinor: 31_240,
			action: { kind: "review_bookings" },
		});
		expect(task.detail).toBe(
			`3 mit Vorschlag, 4 ohne Anhaltspunkt, zusammen ${eur(31_240)}.`,
		);
	});

	it("keeps investing available without making it a task", () => {
		expect(investmentOpportunity(null)).toBeNull();
		expect(
			investmentOpportunity({
				bankMinor: MIN_TRANSFER_MINOR - 1,
				brokerMinor: MIN_ORDER_MINOR - 1,
			}),
		).toBeNull();
		expect(
			investmentOpportunity({ bankMinor: 431_300, brokerMinor: 10_700 }),
		).toEqual({ bankMinor: 431_300, brokerMinor: 10_700 });
		expect(
			investmentOpportunity({
				bankMinor: MIN_TRANSFER_MINOR - 1,
				brokerMinor: 60_000,
			}),
		).toEqual({ bankMinor: 0, brokerMinor: 60_000 });
		expect(composeDeskTasks(inputs())).toEqual([]);
	});

	it("never turns old or undated values into chores, even without an active observation", () => {
		const quality = (
			["account", "asset", "liability", "receivable", "fxRate"] as const
		).flatMap((kind) => [
			{ id: `${kind}-old`, kind, name: kind, state: "stale", ageDays: 365 },
			...(kind === "fxRate"
				? []
				: [
						{
							id: `${kind}-missing`,
							kind,
							name: kind,
							state: "missing",
							ageDays: null,
						},
					]),
		]);
		expect(composeDeskTasks(inputs({ quality }))).toEqual([]);
	});

	it("keeps a missing exchange rate actionable because money is excluded from totals", () => {
		expect(
			composeDeskTasks(
				inputs({
					quality: [
						{
							id: "USD",
							kind: "fxRate",
							name: "Wechselkurs USD",
							state: "missing",
							ageDays: null,
						},
					],
				}),
			),
		).toMatchObject([
			{
				severity: "review",
				title: "Wechselkurs USD fehlt",
				action: { kind: "open", href: "/settings" },
			},
		]);
	});

	it("keeps optional, stale and explicitly non-actionable observations off the desk", () => {
		const observation = {
			id: "obs",
			key: "test",
			severity: "review" as const,
			title: "Hinweis",
			explanation: "Kontext",
			impactMinor: null,
			currency: null,
		};
		const observations = [
			{ ...observation, type: "lifestyle_creep", actionable: false },
			{ ...observation, type: "stale_asset_valuation", actionable: true },
			{ ...observation, type: "recurring_price_increase", actionable: true },
			{ ...observation, type: "unusual_spend", actionable: true },
			{ ...observation, type: "liquidity_below_floor", actionable: false },
		];
		expect(composeDeskTasks(inputs({ observations }))).toEqual([]);
	});

	it("keeps real liquidity problems on the desk and only counts base-currency impact", () => {
		const observation = {
			id: "a",
			key: "liquidity:reserve",
			type: "liquidity_below_floor",
			actionable: true,
			severity: "urgent" as const,
			title: "Reserve unterschritten",
			explanation: "Kontext",
			impactMinor: 50_000,
			currency: "EUR",
		};
		expect(
			composeDeskTasks(inputs({ observations: [observation] })),
		).toMatchObject([
			{
				severity: "urgent",
				amountMinor: 50_000,
				action: { kind: "observation", observationId: "a" },
			},
		]);
		expect(
			composeDeskTasks(
				inputs({ observations: [{ ...observation, currency: "USD" }] }),
			)[0].amountMinor,
		).toBeNull();
	});

	it("orders by severity, then money at stake, then as composed", () => {
		const task = (
			key: string,
			severity: DeskTask["severity"],
			amountMinor: number | null,
		): DeskTask => ({
			key,
			severity,
			title: key,
			detail: "",
			amountMinor,
			action: { kind: "open", href: "/" },
		});
		const ordered = orderTasks([
			task("c", "info", 900_000),
			task("b", "review", null),
			task("a", "review", 10_000),
			task("z", "urgent", null),
			task("d", "review", null),
		]).map((row) => row.key);
		expect(ordered).toEqual(["z", "a", "b", "d", "c"]);
	});

	it("keeps keys stable across identical inputs", () => {
		const input = inputs({
			bookings: { open: 2, withProposal: 1, amountMinor: 100 },
		});
		expect(composeDeskTasks(input).map((task) => task.key)).toEqual(
			composeDeskTasks(input).map((task) => task.key),
		);
	});
});

describe("filed summary", () => {
	it("groups by merchant and category, at most five lines", () => {
		const rows = [
			...Array.from({ length: 4 }, () => ({
				merchant: "Rewe",
				categoryName: "Lebensmittel",
			})),
			{ merchant: "Aral", categoryName: "Auto" },
			{ merchant: "Netflix", categoryName: "Abos" },
		];
		expect(filedSummary(rows)).toEqual([
			"Rewe → Lebensmittel (4)",
			"Aral → Auto (1)",
			"Netflix → Abos (1)",
		]);
		const many = Array.from({ length: 8 }, (_, index) => ({
			merchant: `Händler ${index}`,
			categoryName: "Sonstiges",
		}));
		const summary = filedSummary(many);
		expect(summary).toHaveLength(5);
		expect(summary[4]).toBe("4 weitere Buchungen");
	});
});
