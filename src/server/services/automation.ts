import { and, eq, lte, sql } from "drizzle-orm";
import { todayIso } from "@/domain/dates";
import { recapHasEnoughData } from "@/domain/monthly-recap";
import { db, pool } from "@/server/db";
import { user } from "@/server/db/auth-schema";
import {
	scalableMarketCloses as closes,
	externalConnections as external,
	automationJobs as jobs,
} from "@/server/db/schema";
import { logger } from "@/server/logger";
import { fileAutomatically } from "./automatic-categorisation";
import { syncDueConnections } from "./connections";
import { fileCertain } from "./desk";
import { exchangeHistory } from "./ecb";
import {
	getFinancialProfile,
	reviewDue,
	weeklyCashflowReport,
} from "./hr-koerner";
import { getKatasterSummary } from "./kataster";
import { lastFullMonth, recapCashflow } from "./monthly-recap";
import { captureWorthDay } from "./net-worth";
import { runRecurringDetection } from "./recurring";
import { syncRemiseConnection } from "./remise";
import {
	refreshBrokerHistory,
	scalableMarketPulse,
	syncScalableHostedConnection,
} from "./scalable-hosted";

const minute = 60000;
type Report = typeof jobs.$inferSelect.report;
type Job = {
	task: string;
	minutes: number;
	run: () => Promise<Report> | Promise<void>;
};

// Reserve before starting I/O. A crashed worker leaves a bounded retry delay.
// A separate session lock keeps long jobs from overlapping even past that delay.
export async function runJobs(userId: string, tasks: Job[]) {
	const client = await pool.connect();
	let lost = false;
	client.on("error", () => {
		lost = true;
	});
	try {
		const lock = await client.query(
			"select pg_try_advisory_lock(hashtextextended($1, 0)) as held",
			[`fortuna:automation:${userId}`],
		);
		if (!lock.rows[0].held) return;
		for (const { task, minutes, run } of tasks) {
			if (lost) return;
			const nextAt = new Date(Date.now() + Math.min(10, minutes) * minute);
			const [claim] = await db
				.insert(jobs)
				.values({ userId, task, nextAt })
				.onConflictDoUpdate({
					target: [jobs.userId, jobs.task],
					set: { nextAt },
					setWhere: lte(jobs.nextAt, sql`now()`),
				})
				.returning({ nextAt: jobs.nextAt });
			if (!claim) continue;
			const owned = and(
				eq(jobs.userId, userId),
				eq(jobs.task, task),
				eq(jobs.nextAt, claim.nextAt),
			);
			try {
				const report = await run();
				await db
					.update(jobs)
					.set({
						nextAt: new Date(Date.now() + minutes * minute),
						failed: false,
						completedAt: new Date(),
						report: report ?? null,
					})
					.where(owned);
			} catch {
				logger.warn("Background task failed", {
					event: "automation.failed",
					task,
				});
				await db
					.update(jobs)
					.set({
						nextAt: new Date(Date.now() + Math.min(minutes, 15) * minute),
						failed: true,
					})
					.where(owned);
			}
		}
	} finally {
		client.release(true);
	}
}

export function closeWindow(now: Date) {
	return (
		new Intl.DateTimeFormat("de-DE", {
			timeZone: "Europe/Berlin",
			hour: "2-digit",
			minute: "2-digit",
			hourCycle: "h23",
		}).format(now) >= "22:15"
	);
}

export async function captureClose(userId: string, now = new Date()) {
	const date = todayIso(now);
	if (
		!closeWindow(now) ||
		(await db.query.scalableMarketCloses.findFirst({
			where: and(eq(closes.userId, userId), eq(closes.date, date)),
		}))
	)
		return;
	const row = await db.query.externalConnections.findFirst({
		where: and(
			eq(external.userId, userId),
			eq(external.provider, "scalable_hosted_cli"),
			eq(external.status, "active"),
		),
	});
	if (
		!row?.lastSyncAt ||
		now.getTime() - row.lastSyncAt.getTime() > 30 * minute ||
		row.lastError
	)
		return;
	const pulse = await scalableMarketPulse(userId);
	if (
		pulse.status !== "available" ||
		pulse.skipped ||
		!pulse.quotedAt ||
		pulse.confirmedNetWorthMinor === null ||
		pulse.indicativeNetWorthMinor === null ||
		todayIso(pulse.checkedAt) !== date
	)
		return;
	await db
		.insert(closes)
		.values({
			userId,
			date,
			currency: pulse.currency,
			confirmedNetWorthMinor: pulse.confirmedNetWorthMinor,
			indicativeNetWorthMinor: pulse.indicativeNetWorthMinor,
			marketDeltaMinor: pulse.deltaMinor,
			quotedAt: pulse.quotedAt,
			observedAt: pulse.checkedAt,
		})
		.onConflictDoNothing();
}

export async function runAutomation(userId: string) {
	let changed = false;
	const provider = async (name: string, read: () => Promise<unknown>) => {
		const row = await db.query.externalConnections.findFirst({
			columns: { status: true, lastSyncAt: true },
			where: and(eq(external.userId, userId), eq(external.provider, name)),
		});
		if (
			(row?.status === "active" || row?.status === "error") &&
			(!row.lastSyncAt ||
				Date.now() - row.lastSyncAt.getTime() >= 6 * 60 * minute)
		)
			await read();
	};
	await runJobs(userId, [
		{
			task: "bank",
			minutes: 5,
			run: async () => {
				const result = await syncDueConnections(userId, new Date(), null);
				changed = !!(result.imported || result.promoted);
				if (result.failed) throw new Error();
			},
		},
		{
			task: "scalable",
			minutes: 5,
			run: async () => {
				if (await syncScalableHostedConnection(userId, true)) changed = true;
			},
		},
		{ task: "worth", minutes: 5, run: () => captureWorthDay(userId) },
		{
			task: "broker-history",
			minutes: 360,
			run: () => refreshBrokerHistory(userId),
		},
		{ task: "close", minutes: 5, run: () => captureClose(userId) },
		{
			task: "remise",
			minutes: 60,
			run: () => provider("remise", () => syncRemiseConnection(userId)),
		},
		{
			task: "kataster",
			minutes: 60,
			run: () => provider("kataster", () => getKatasterSummary(userId)),
		},
		{
			task: "fx",
			minutes: 60,
			run: async () => {
				if ((await exchangeHistory()).failed) throw new Error();
			},
		},
		{
			task: "recurring",
			minutes: 360,
			run: async () => {
				await runRecurringDetection(userId);
			},
		},
		{
			task: "filing",
			minutes: 5,
			run: async () => {
				await fileCertain(userId, true);
				await fileAutomatically(userId, true);
			},
		},
		{
			task: "review",
			minutes: 5,
			run: async () => {
				await reviewDue(userId, changed);
			},
		},
		{
			task: "week",
			minutes: 60,
			run: async () => {
				if (!(await getFinancialProfile(userId)).weeklyReportEnabled)
					return null;
				const today = todayIso();
				const report = await weeklyCashflowReport(userId, today);
				return {
					period: today,
					currency: report.baseCurrency,
					netMinor: report.totals.netMinor,
				};
			},
		},
		{
			task: "month",
			minutes: 360,
			run: async () => {
				const month = lastFullMonth(todayIso());
				const { cashflow, firstBooking } = await recapCashflow(userId, month);
				const figures = cashflow.months[0];
				if (
					figures &&
					recapHasEnoughData(month, firstBooking, figures.transactionCount)
				)
					return {
						period: month,
						currency: cashflow.baseCurrency,
						netMinor: figures.netMinor,
					};
				return null;
			},
		},
	]);
}

export async function runOwnerAutomation() {
	const email = process.env.OWNER_EMAIL?.trim().toLowerCase();
	const owners = await db
		.select({ id: user.id })
		.from(user)
		.where(email ? eq(user.email, email) : undefined)
		.limit(2);
	if (owners.length === 1) await runAutomation(owners[0].id);
}

export async function savedReports(userId: string) {
	const rows = await db
		.select({
			task: jobs.task,
			report: jobs.report,
			completedAt: jobs.completedAt,
		})
		.from(jobs)
		.where(eq(jobs.userId, userId));
	return rows.filter((row) => row.report !== null);
}

export async function needsProviderAttention(userId: string) {
	const [bank, other] = await Promise.all([
		db.query.bankConnections.findFirst({
			columns: { id: true },
			where: (t, { and, eq, inArray }) =>
				and(eq(t.userId, userId), inArray(t.status, ["expired", "error"])),
		}),
		db.query.externalConnections.findFirst({
			columns: { id: true },
			where: (t, { and, eq, inArray }) =>
				and(
					eq(t.userId, userId),
					inArray(t.provider, ["scalable_hosted_cli", "remise", "kataster"]),
					inArray(t.status, ["expired", "error"]),
				),
		}),
	]);
	return Boolean(bank || other);
}
