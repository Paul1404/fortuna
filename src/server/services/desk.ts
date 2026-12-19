import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { todayIso } from "@/domain/dates";
import {
	composeDeskTasks,
	type DeskObservation,
	filedSummary,
	investmentOpportunity,
	liquidityStructure,
} from "@/domain/desk";
import type { DeskFiled, DeskToday, LazyCash } from "@/domain/desk-contract";
import { reservePot } from "@/domain/progress";
import { db } from "@/server/db";
import { categories, contracts, transactions } from "@/server/db/schema";
import { logger } from "@/server/logger";
import { categoryReview, decisionReview } from "./categorisation";
import { listObservations } from "./hr-koerner";
import { dataQuality } from "./insights";
import { investmentPlan } from "./investment-advice";
import { currentNetWorthInput } from "./net-worth";
import { bankSyncInProgress } from "./sync-coalescing";

/**
 * How many uncategorised bookings one auto-filing pass reads. Far above a
 * normal sync; a first import of years of history is filed over several
 * visits rather than in one long request.
 */
const FILE_LIMIT = 2_000;

/**
 * Applies every proposal that only repeats a decision the owner already made
 * — their rule, their recurring payment, their merchant default, an unbroken
 * history — to bookings that have no category, and nothing that rests on a
 * guess. The rows are marked `auto`, so rules and detection may still
 * overwrite them, an owner edit makes them `manual`, and `unfile` can take
 * them back while they are untouched.
 *
 * Idempotent: a second call finds nothing certain left to file. The update
 * itself re-checks that the row is still uncategorised, so a concurrent edit
 * by the owner always wins.
 */
export async function fileCertain(
	userId: string,
	offline = false,
): Promise<DeskFiled> {
	const review = await categoryReview(userId, {
		limit: FILE_LIMIT,
		mode: "automatic",
	});
	if (review.certain.length && (await bankSyncInProgress(userId)))
		return { count: 0, transactionIds: [], summary: [] };
	return fileReviewed(userId, review, offline);
}

export async function fileReviewed(
	userId: string,
	review: Awaited<ReturnType<typeof categoryReview>>,
	offline = false,
	versions?: { id: string; version: string }[],
) {
	const picks = review.certain.filter(
		(row) => row.suggestion?.certain === true,
	);
	if (picks.length === 0) return { count: 0, transactionIds: [], summary: [] };

	// Only categories the owner has. The proposal comes from their own data,
	// but a category deleted since would otherwise dangle.
	const categoryIds = [
		...new Set(picks.map((row) => row.suggestion?.categoryId as string)),
	];
	const owned = new Map(
		(
			await db
				.select({ id: categories.id, name: categories.name })
				.from(categories)
				.where(
					and(
						eq(categories.userId, userId),
						inArray(categories.id, categoryIds),
					),
				)
		).map((row) => [row.id, row.name]),
	);

	const filed = await db.transaction(async (tx) => {
		const done: { id: string; merchant: string; categoryName: string }[] = [];
		// One statement per category keeps this to a handful of round trips.
		const byCategory = new Map<string, typeof picks>();
		for (const row of picks) {
			const categoryId = row.suggestion?.categoryId as string;
			if (!owned.has(categoryId)) continue;
			byCategory.set(categoryId, [...(byCategory.get(categoryId) ?? []), row]);
		}
		for (const [categoryId, rows] of byCategory) {
			const updated = await tx
				.update(transactions)
				.set({ categoryId, categorySource: "auto", offlineFiled: offline })
				.where(
					and(
						eq(transactions.userId, userId),
						inArray(
							transactions.id,
							rows.map((row) => row.id),
						),
						versions
							? or(
									...versions.map((v) =>
										and(
											eq(transactions.id, v.id),
											sql`xmin::text=${v.version}`,
										),
									),
								)
							: undefined,
						eq(transactions.status, "booked"),
						isNull(transactions.categoryId),
						isNull(transactions.transferGroupId),
						sql`${transactions.type} <> 'transfer'`,
						sql`${transactions.categorySource} is distinct from 'manual'`,
					),
				)
				.returning({ id: transactions.id });
			const updatedIds = new Set(updated.map((row) => row.id));
			for (const row of rows)
				if (updatedIds.has(row.id))
					done.push({
						id: row.id,
						merchant:
							row.merchantName ??
							row.counterpartyName ??
							row.description.slice(0, 40),
						categoryName: owned.get(categoryId) ?? "—",
					});
		}
		return done;
	});

	return {
		count: filed.length,
		transactionIds: filed.map((row) => row.id),
		summary: filedSummary(filed),
	};
}

/**
 * `fileCertain` after a bank import, where the new bookings arrive. Filing is
 * a courtesy on top of the sync: a failure is logged by class and never turns
 * a successful import into a failed one.
 */
export async function fileCertainAfterImport(
	userId: string,
): Promise<DeskFiled | null> {
	try {
		return await fileCertain(userId);
	} catch (error) {
		logger.warn("Auto-filing after import failed", {
			event: "desk.file_certain.failed",
			userId,
			errorClass: error instanceof Error ? error.name : "UnknownError",
		});
		return null;
	}
}

// Clearing a category is itself an owner decision. Keep that marker across
// later imports and visits, including when a deterministic rule still matches.
export async function unfile(
	userId: string,
	transactionIds: readonly string[],
): Promise<{ cleared: number }> {
	if (transactionIds.length === 0) return { cleared: 0 };
	const rows = await db
		.update(transactions)
		.set({ categoryId: null, categorySource: "manual", offlineFiled: false })
		.where(
			and(
				eq(transactions.userId, userId),
				inArray(transactions.id, [...transactionIds]),
				inArray(transactions.categorySource, ["auto", "ai"]),
				isNull(transactions.transferGroupId),
				sql`${transactions.type} <> 'transfer'`,
			),
		)
		.returning({ id: transactions.id });
	return { cleared: rows.length };
}

export async function deskToday(userId: string): Promise<DeskToday> {
	const today = todayIso();
	const [
		review,
		[queue],
		observationRows,
		quality,
		invest,
		worth,
		contractRows,
	] = await Promise.all([
		decisionReview(userId),
		db
			.select({
				all: sql<number>`count(*)::int`,
				pending: sql<number>`count(*) filter(where ${transactions.status} = 'pending')::int`,
			})
			.from(transactions)
			.where(
				and(
					eq(transactions.userId, userId),
					isNull(transactions.categoryId),
					isNull(transactions.transferGroupId),
					sql`${transactions.type} <> 'transfer'`,
				),
			),
		listObservations(userId),
		dataQuality(userId),
		investmentPlan(userId),
		currentNetWorthInput(userId),
		db
			.select({
				id: contracts.id,
				name: contracts.name,
				accountId: contracts.accountId,
				status: contracts.status,
				startDate: contracts.startDate,
				endDate: contracts.endDate,
				cancellationDate: contracts.cancellationDate,
				renewalDate: contracts.renewalDate,
				noticePeriodDays: contracts.noticePeriodDays,
			})
			.from(contracts)
			.where(eq(contracts.userId, userId)),
	]);
	const baseCurrency = worth.input.baseCurrency;

	const open = [...review.certain, ...review.uncertain, ...review.unknown];
	const bookings = {
		open: open.length + review.remaining,
		withProposal: review.certain.length + review.uncertain.length,
		amountMinor: open
			.filter((row) => row.currency === baseCurrency)
			.reduce((sum, row) => sum + Math.abs(row.amountMinor), 0),
	};

	const now = new Date();
	const observations: DeskObservation[] = observationRows
		.filter(
			(row) =>
				row.status === "open" ||
				(row.status === "snoozed" &&
					row.snoozedUntil !== null &&
					row.snoozedUntil <= now),
		)
		.map((row) => ({
			id: row.id,
			type: row.type,
			actionable: row.actionable,
			key: row.key,
			severity: row.severity,
			title: row.title,
			explanation: row.explanation,
			impactMinor: row.impactMinor,
			currency: row.currency,
		}));

	// "Anlegen" decides what is free; the desk only names it.
	const { plan, reserve } = invest;
	const lazy: LazyCash | null =
		reserve.reserveMinor === null
			? null
			: {
					bankCashMinor: invest.bankCashMinor,
					reserveMinor: reserve.reserveMinor,
					cashTargetMinor: plan.cashTargetMinor,
					excessMinor: plan.bankFreeMinor,
				};

	const tasks = composeDeskTasks({
		today,
		baseCurrency,
		bookings,
		observations,
		quality: quality.entries,
	});

	return {
		asOf: today,
		filing: {
			pending: queue.pending,
			automatic: Math.max(0, queue.all - queue.pending - bookings.open),
		},
		baseCurrency,
		tasks,
		investmentOpportunity: investmentOpportunity(
			invest.depotCount > 0 && plan.ready
				? { bankMinor: plan.bankFreeMinor, brokerMinor: plan.brokerFreeMinor }
				: null,
		),
		liquidity: liquidityStructure({
			netWorth: worth.input,
			contracts: contractRows,
			assetSyncSources: worth.assetSyncSources,
			receivableDueDates: worth.receivableDueDates,
		}),
		lazyCash: lazy,
		reservePot: reservePot(invest.bankCashMinor, reserve),
	};
}

function pendingFiling(userId: string) {
	return and(
		eq(transactions.userId, userId),
		eq(transactions.offlineFiled, true),
		inArray(transactions.categorySource, ["auto", "ai"]),
		isNull(transactions.transferGroupId),
		sql`${transactions.type} <> 'transfer'`,
	);
}
export function pendingFilings(userId: string) {
	return db
		.select({
			id: transactions.id,
			date: transactions.bookingDate,
			description: transactions.description,
			category: categories.name,
			amountMinor: transactions.amountMinor,
			currency: transactions.currency,
		})
		.from(transactions)
		.innerJoin(
			categories,
			and(
				eq(categories.id, transactions.categoryId),
				eq(categories.userId, userId),
			),
		)
		.where(pendingFiling(userId))
		.orderBy(transactions.bookingDate, transactions.id)
		.limit(100);
}
export async function acceptFilings(userId: string, ids: string[]) {
	await db
		.update(transactions)
		.set({ offlineFiled: false })
		.where(and(pendingFiling(userId), inArray(transactions.id, ids)));
}
