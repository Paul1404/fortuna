import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, expect, it, vi } from "vitest";
import { db, pool } from "@/server/db";
import { user } from "@/server/db/auth-schema";
import {
	brokerDays,
	investmentSourceAccounts as sources,
	worthDays,
} from "@/server/db/schema";
import { createAccount } from "@/server/services/accounts";
import { storeBrokerDays } from "@/server/services/broker-days";
import { exportNetWorthCsv } from "@/server/services/export";
import { recapReport } from "@/server/services/insights";
import {
	captureWorthDay,
	currentNetWorth,
	netWorthAt,
	netWorthHistory,
} from "@/server/services/net-worth";

const userId = randomUUID();
afterAll(async () => {
	vi.useRealTimers();
	await db.delete(user).where(eq(user.id, userId));
	await pool.end();
});
it("preserves confirmed closes, protects the cash split and recaptures today's full total", async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(new Date("2026-06-05T12:00:00Z"));
	await db
		.insert(user)
		.values({ id: userId, email: `${userId}@example.invalid`, name: "Demo" });
	const manual = await createAccount(userId, {
		name: "Depot",
		currency: "EUR",
		type: "investment",
		openingBalanceDate: "2026-06-01",
		openingBalanceMinor: 500,
	});
	const quotedAt = new Date("2026-06-04T21:00:00Z");
	const [a] = await db
		.insert(sources)
		.values({
			userId,
			linkedAccountId: manual.id,
			provider: "scalable",
			method: "cli",
			sourceAccountId: userId,
			currency: "EUR",
			cashBalanceMinor: 150,
			portfolioValueMinor: 850,
			cashValuationAt: quotedAt,
			portfolioValuationAt: quotedAt,
		})
		.returning();
	const row = {
		accountId: a.id,
		currency: "EUR",
		date: "2026-06-02",
		cashMinor: 20,
		portfolioMinor: 780,
	};
	await expect(
		storeBrokerDays(randomUUID(), [row], "statement"),
	).rejects.toThrow();
	await expect(
		storeBrokerDays(userId, [row, row], "statement"),
	).rejects.toThrow();
	await storeBrokerDays(userId, [row], "statement");
	const chart = [
		{ ...row, cashMinor: null },
		{ ...row, date: "2026-06-03", cashMinor: null, portfolioMinor: 900 },
		{
			...row,
			date: "2026-06-04",
			cashMinor: null,
			portfolioMinor: 999,
			quotedAt,
		},
	];
	await storeBrokerDays(userId, chart, "chart");
	await captureWorthDay(userId);
	vi.setSystemTime(new Date("2026-06-05T18:00:00Z"));
	await db
		.update(sources)
		.set({ portfolioValueMinor: 900, portfolioValuationAt: new Date() })
		.where(eq(sources.id, a.id));
	await storeBrokerDays(userId, chart, "chart");
	await captureWorthDay(userId);
	expect(
		await db.select().from(worthDays).where(eq(worthDays.userId, userId)),
	).toMatchObject([{ snapshot: { netWorthMinor: 1050 } }]);
	expect(
		await db.select().from(brokerDays).where(eq(brokerDays.userId, userId)),
	).toHaveLength(3);
	const points = await netWorthHistory(userId, 1, "daily");
	expect(points).toMatchObject([
		{ coverage: "partial", netWorthMinor: 500 },
		{ cashMinor: 20, netWorthMinor: 800 },
		{ cashMinor: null, investmentsMinor: null, netWorthMinor: 900 },
		{ netWorthMinor: 1000 },
		{ netWorthMinor: (await currentNetWorth(userId)).netWorthMinor },
	]);
	const report = await recapReport(userId, {
		metric: "cash",
		months: 3,
		interval: "daily",
		mode: "change",
	});
	expect(report.points.map((p) => p.date)).toEqual(["2026-06-05"]);
	expect(await exportNetWorthCsv(userId, 6, "daily")).toContain(
		"Rekonstruiert mit Depotgesamtwert",
	);
	vi.setSystemTime(new Date("2026-06-06T09:00:00Z"));
	expect(await netWorthAt(userId, "2026-06-05")).toMatchObject({
		coverage: "actual",
		netWorthMinor: 1050,
	});
});
