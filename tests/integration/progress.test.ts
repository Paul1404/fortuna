import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { addDays, addMonths, startOfMonth, todayIso } from "@/domain/dates";
import { db, pool } from "@/server/db";
import { user } from "@/server/db/auth-schema";
import {
	investmentSourceAccounts,
	investmentSourceTransactions,
} from "@/server/db/schema";
import { createAccount } from "@/server/services/accounts";
import { addValuation, createAsset } from "@/server/services/assets";
import { storeBrokerDays } from "@/server/services/broker-days";
import { cashflowReport } from "@/server/services/cashflow";
import { createCategory } from "@/server/services/categories";
import { recapReport } from "@/server/services/insights";
import { netWorthProgress } from "@/server/services/progress";
import { insertTransactions } from "@/server/services/transactions";

const d =
	process.env.FORTUNA_INTEGRATION_TEST === "1" ? describe : describe.skip;

d("net-worth progress against PostgreSQL", () => {
	const userId = `it-${randomUUID()}`;
	const today = todayIso();
	const lastMonth = startOfMonth(addMonths(startOfMonth(today), -1));
	const opening = addDays(lastMonth, -10);

	beforeAll(async () => {
		await db.insert(user).values({
			id: userId,
			name: "Progress Test",
			email: `${userId}@example.invalid`,
		});
		const giro = await createAccount(userId, {
			name: "Giro",
			type: "current",
			currency: "EUR",
			openingBalanceMinor: 100_000,
			openingBalanceDate: opening,
		});
		const savings = await createAccount(userId, {
			name: "Tagesgeld",
			type: "savings",
			currency: "EUR",
			openingBalanceMinor: 0,
			openingBalanceDate: opening,
		});
		const transfer = await createCategory(userId, {
			name: "Umbuchung",
			kind: "transfer",
		});
		await insertTransactions(
			userId,
			giro.id,
			[
				{
					bookingDate: lastMonth,
					amountMinor: 300_000,
					currency: "EUR",
					description: "Gehalt",
				},
				{
					bookingDate: addDays(lastMonth, 5),
					amountMinor: -120_000,
					currency: "EUR",
					description: "Miete",
				},
				{
					bookingDate: addDays(lastMonth, 7),
					amountMinor: -50_000,
					currency: "EUR",
					description: "Übertrag Tagesgeld",
					categoryId: transfer.id,
				},
				// Today: money to the depot. A transfer, not spending.
				{
					bookingDate: today,
					amountMinor: -50_000,
					currency: "EUR",
					description: "Übertrag Depot",
					categoryId: transfer.id,
				},
			],
			{ importSource: "test" },
		);
		await insertTransactions(
			userId,
			savings.id,
			[
				{
					bookingDate: addDays(lastMonth, 7),
					amountMinor: 50_000,
					currency: "EUR",
					description: "Übertrag vom Giro",
					categoryId: transfer.id,
				},
			],
			{ importSource: "test" },
		);
		const car = await createAsset(userId, {
			name: "Auto",
			category: "vehicle",
			currency: "EUR",
			currentValueMinor: 1_000_000,
			valuationDate: opening,
		});
		await addValuation(userId, {
			assetId: car.id,
			date: addDays(lastMonth, 14),
			valueMinor: 1_020_000,
		});
		// A depot whose history begins today with the deposit above; it is
		// now worth 1 000 € including 100 € of cash.
		const [depot] = await db
			.insert(investmentSourceAccounts)
			.values({
				userId,
				provider: "scalable",
				sourceAccountId: `acc-${userId}`,
				method: "cli",
				currency: "EUR",
				cashBalanceMinor: 10_000,
				portfolioValueMinor: 90_000,
				portfolioValuationAt: new Date(),
				cashValuationAt: new Date(),
			})
			.returning();
		// These zeroes are documented opening balances, never inferred from silence.
		await storeBrokerDays(
			userId,
			[opening, addDays(lastMonth, -1), addDays(startOfMonth(today), -1)].map(
				(date) => ({
					date,
					currency: "EUR",
					cashMinor: 0,
					portfolioMinor: 0,
					accountId: depot.id,
				}),
			),
			"statement",
		);
		await db.insert(investmentSourceTransactions).values({
			userId,
			accountId: depot.id,
			sourceId: "dep-1",
			sourceFingerprint: "dep-1",
			occurredAt: new Date(),
			kind: "deposit",
			status: "SETTLED",
			amountMinor: 50_000,
			currency: "EUR",
			encryptedRawMetadata: "test",
		});
	});

	afterAll(async () => {
		await db.delete(user).where(eq(user.id, userId));
		await pool.end();
	});

	it("compares the same accounts and assets across the first broker reading", async () => {
		const input = {
			metric: "net_worth",
			interval: "monthly",
			months: 6,
			mode: "change",
		} as const;
		const recap = await recapReport(userId, input);
		expect(recap.current.netWorthMinor).toBe(1_350_000);
		expect(recap.points.map((p) => p.valueMinor)).toEqual([0, 200_000, 50_000]);
		const cash = await recapReport(userId, {
			...input,
			metric: "cash",
			mode: "totals",
		});
		expect(cash.points.map((p) => p.valueMinor)).toEqual([
			100_000, 100_000, 280_000, 240_000,
		]);
	});

	it("splits last month into saving and revaluation, transfers excluded", async () => {
		const progress = await netWorthProgress(userId, "last_month");
		expect(progress.growth).toMatchObject({
			savingMinor: 180_000,
			marketMinor: 20_000,
			otherMinor: 0,
			totalMinor: 200_000,
			// Last month ended before the depot's first activity: it was empty.
			depot: "included",
		});
	});

	it("counts the depot's gain beyond the deposit as market, the deposit as neither", async () => {
		const progress = await netWorthProgress(userId, "month");
		expect(progress.growth).toMatchObject({
			savingMinor: 0,
			// 1 000 € now, 500 € of it paid in this month.
			marketMinor: 50_000,
			otherMinor: 0,
			totalMinor: 50_000,
			depot: "included",
		});
	});

	it("counts the last full month in the streak, never the running one", async () => {
		const progress = await netWorthProgress(userId, "year");
		expect(progress.streak).toEqual({
			months: 1,
			since: lastMonth.slice(0, 7),
			fullMonths: 1,
		});
		const growth = progress.growth;
		expect(growth).not.toBeNull();
		if (growth)
			expect(growth.savingMinor + growth.marketMinor + growth.otherMinor).toBe(
				growth.totalMinor,
			);
	});

	it("shows a known zero and a new valuation one day later without inventing earlier history", async () => {
		const id = `it-${randomUUID()}`;
		await db
			.insert(user)
			.values({ id, name: "History", email: `${id}@example.invalid` });
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date("2026-03-01T12:00:00Z"));
		try {
			const asset = await createAsset(id, {
				name: "Auto",
				category: "vehicle",
				currency: "EUR",
				currentValueMinor: 0,
				valuationDate: "2026-02-28",
			});
			const report = () =>
				recapReport(id, {
					metric: "assets",
					interval: "monthly",
					months: 6,
					mode: "totals",
				});
			await addValuation(id, {
				assetId: asset.id,
				date: "2026-03-01",
				valueMinor: 12000,
			});
			const recap = await report();
			expect(recap.points).toMatchObject([
				{ date: "2026-02-28", valueMinor: 0 },
				{ date: "2026-03-01", valueMinor: 12000 },
			]);
			expect(recap.maturity.chartReady).toBe(true);
			const manual = await createAccount(id, {
				name: "Depot",
				type: "investment",
				currency: "EUR",
				openingBalanceDate: "2026-02-28",
				openingBalanceMinor: 5000,
			});
			await db.insert(investmentSourceAccounts).values({
				userId: id,
				provider: "scalable",
				method: "cli",
				sourceAccountId: id,
				linkedAccountId: manual.id,
				currency: "EUR",
				portfolioValueMinor: 7000,
			});
			const linked = await report();
			expect(linked.delta).toBeNull();
			expect(linked.points.at(-1)?.breakBefore).toBe(true);
			expect(linked.current.totalAssetsMinor).toBe(19000);
			expect(linked.points.map((p) => p.valueMinor)).toEqual([5000, 19000]);
		} finally {
			vi.useRealTimers();
			await db.delete(user).where(eq(user.id, id));
		}
	});

	it("counts only priced booked cashflow and reports only relevant FX gaps", async () => {
		const account = await createAccount(userId, {
			name: "Test",
			type: "current",
			currency: "XTS",
		});
		const transfer = await createCategory(userId, {
			name: "Intern",
			kind: "transfer",
		});
		const report = () => cashflowReport(userId, { months: 1 });
		await insertTransactions(
			userId,
			account.id,
			[
				{
					bookingDate: today,
					amountMinor: -123,
					currency: "XTS",
					description: "Intern",
					categoryId: transfer.id,
				},
				{
					bookingDate: today,
					amountMinor: -124,
					currency: "XTS",
					description: "Offen",
					status: "pending",
				},
			],
			{ importSource: "test" },
		);
		expect((await report()).unconverted).toEqual([]);
		await insertTransactions(
			userId,
			account.id,
			[
				{
					bookingDate: today,
					amountMinor: -125,
					currency: "XTS",
					description: "Kauf",
				},
			],
			{ importSource: "test" },
		);
		const result = await report();
		expect(result.unconverted).toEqual(["XTS"]);
		expect(result.months[0]).toMatchObject({
			transactionCount: 0,
			netMinor: 0,
		});
	});
});
