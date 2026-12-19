import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { todayIso } from "@/domain/dates";
import { db, pool } from "@/server/db";
import { user } from "@/server/db/auth-schema";
import {
	externalConnections,
	automationJobs as jobs,
	scalableMarketCloses,
} from "@/server/db/schema";
import { createAccount } from "@/server/services/accounts";
import {
	captureClose,
	closeWindow,
	runAutomation,
	runJobs,
	savedReports,
} from "@/server/services/automation";
import { lastFullMonth } from "@/server/services/monthly-recap";
import * as worth from "@/server/services/net-worth";
import { scalableMarketPulse } from "@/server/services/scalable-hosted";
import { insertTransactions } from "@/server/services/transactions";

vi.mock("@/server/services/scalable-hosted", () => ({
	scalableMarketPulse: vi.fn(),
}));
const id = randomUUID();
beforeAll(async () => {
	await db
		.insert(user)
		.values({ id, name: "Demo", email: `${id}@example.invalid` });
});
afterAll(async () => {
	await db.delete(user).where(eq(user.id, id));
	await pool.end();
});
it("reserves work across sessions, retries overdue failures once and continues independent jobs", async () => {
	const run = vi.fn(async () => {});
	const fail = vi.fn(async () => {
		throw new Error();
	});
	const tasks = [
		{ task: "failed", minutes: 60, run: fail },
		{ task: "ok", minutes: 5, run },
	];
	await Promise.all([runJobs(id, tasks), runJobs(id, tasks)]);
	await runJobs(id, tasks);
	expect(run).toHaveBeenCalledTimes(1);
	expect(fail).toHaveBeenCalledTimes(1);
	const rows = await db.select().from(jobs).where(eq(jobs.userId, id));
	expect(rows.find((r) => r.task === "failed")?.failed).toBe(true);
	await db
		.update(jobs)
		.set({ nextAt: new Date(0) })
		.where(eq(jobs.userId, id));
	await Promise.all([runJobs(id, tasks), runJobs(id, tasks)]);
	expect(run).toHaveBeenCalledTimes(2);
	expect(fail).toHaveBeenCalledTimes(2);
});
it("stores only a complete real close once in the Berlin window", async () => {
	expect(closeWindow(new Date("2026-07-10T20:14:59Z"))).toBe(false);
	expect(closeWindow(new Date("2026-07-10T20:15:00Z"))).toBe(true);
	const now = new Date("2026-12-10T21:16:00Z");
	await db.insert(externalConnections).values({
		userId: id,
		provider: "scalable_hosted_cli",
		status: "active",
		lastSyncAt: now,
		encryptedSecret: "fixture",
	});
	const pulse = {
		status: "available" as const,
		checkedAt: now,
		quotedAt: now,
		confirmedNetWorthMinor: 100,
		indicativeNetWorthMinor: 102,
		currency: "EUR",
		deltaMinor: 2,
		depot: null,
		skipped: 0,
	};
	vi.mocked(scalableMarketPulse)
		.mockResolvedValueOnce({ ...pulse, skipped: 1 })
		.mockResolvedValue(pulse);
	await captureClose(id, now);
	await captureClose(id, now);
	await captureClose(id, now);
	expect(scalableMarketPulse).toHaveBeenCalledTimes(2);
	expect(
		await db
			.select()
			.from(scalableMarketCloses)
			.where(eq(scalableMarketCloses.userId, id)),
	).toMatchObject([{ date: "2026-12-10", marketDeltaMinor: 2 }]);
});

it("saves cashflow reports even when valuation history is unavailable", async () => {
	const owner = randomUUID();
	await db
		.insert(user)
		.values({ id: owner, name: "Demo", email: `${owner}@example.invalid` });
	const history = vi
		.spyOn(worth, "netWorthAt")
		.mockRejectedValue(new Error("history unavailable"));
	try {
		const today = todayIso();
		const month = lastFullMonth(today);
		const account = await createAccount(owner, {
			name: "Test",
			type: "current",
			currency: "EUR",
		});
		const dates = [1, 2, 3, 4, 5].map((day) => `${month}-0${day}`);
		await insertTransactions(
			owner,
			account.id,
			[...dates, today].map((bookingDate, i) => ({
				bookingDate,
				description: `Test ${i}`,
				currency: "EUR",
				amountMinor: 100,
			})),
			{ importSource: "test" },
		);
		const block = [
			"bank",
			"scalable",
			"close",
			"remise",
			"kataster",
			"fx",
			"recurring",
			"filing",
			"review",
		];
		await db.insert(jobs).values(
			block.map((task) => ({
				userId: owner,
				task,
				nextAt: new Date(Date.now() + 3600000),
			})),
		);
		await runAutomation(owner);
		expect((await savedReports(owner)).map((r) => r.report)).toEqual(
			expect.arrayContaining([
				{ period: month, currency: "EUR", netMinor: 500 },
				{ period: today, currency: "EUR", netMinor: 100 },
			]),
		);
		expect(history).not.toHaveBeenCalled();
	} finally {
		history.mockRestore();
		await db.delete(user).where(eq(user.id, owner));
	}
});
