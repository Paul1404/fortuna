import { and, eq, inArray, isNull, lt, ne, or, sql } from "drizzle-orm";
import {
	classificationPicks,
	classificationRequest,
	type FilingReason,
} from "@/domain/automatic-categorisation";
import { normalizeDescription, slugify } from "@/domain/normalize";
import { db } from "@/server/db";
import { categories, transactions as t } from "@/server/db/schema";
import { createCategory, lockCategoryCreation } from "./categories";
import { categoryReview } from "./categorisation";
import { automaticAccess, automaticTurn } from "./copilot";
import { CopilotOperationBusyError } from "./copilot-operation-lock";
import { fileReviewed } from "./desk";
import { bankSyncInProgress } from "./sync-coalescing";

const batchSize = 20;
const version = sql<string>`xmin::text`;

function eligible(userId: string) {
	return and(
		eq(t.userId, userId),
		eq(t.status, "booked"),
		ne(t.type, "transfer"),
		isNull(t.transferGroupId),
		isNull(t.categoryId),
		sql`${t.categorySource} is distinct from 'manual'`,
		eq(t.aiReviewed, false),
	);
}

// A short lease survives process loss. Never hold a transaction over model I/O.
export async function fileAutomatically(userId: string, offline = false) {
	const done: string[] = [];
	// Bound worker time while draining a typical import in one scheduled run.
	for (let batch = 0; batch < (offline ? 3 : 1); batch++) {
		const result = await fileBatch(userId, offline);
		done.push(...result.ids);
		if (!result.more) break;
	}
	return done;
}

async function fileBatch(userId: string, offline: boolean) {
	const ready = and(
		eligible(userId),
		or(isNull(t.aiRetryAt), lt(t.aiRetryAt, new Date())),
	);
	const candidates = await db
		.select({ id: t.id })
		.from(t)
		.where(ready)
		.orderBy(sql`coalesce(${t.aiRetryAt}, ${t.createdAt})`, t.id)
		.limit(batchSize);
	if (!candidates.length || (await bankSyncInProgress(userId)))
		return { ids: [], more: false };
	const ids = candidates.map((r) => r.id);
	const review = await categoryReview(userId, { ids });
	const filed = await fileReviewed(userId, review, offline);
	const done = filed.transactionIds;
	const remaining = [...review.uncertain, ...review.unknown].map((r) => r.id);
	if (!remaining.length || !(await automaticAccess(userId)))
		return { ids: done, more: !remaining.length && ids.length === batchSize };
	const choices = await db
		.select({
			id: categories.id,
			name: categories.name,
			kind: categories.kind,
			version,
		})
		.from(categories)
		.where(
			and(
				eq(categories.userId, userId),
				inArray(categories.kind, ["expense", "income"]),
			),
		)
		.orderBy(categories.sortOrder, categories.id);
	const leased = await db
		.update(t)
		.set({ aiRetryAt: new Date(Date.now() + 15 * 60_000) })
		.where(and(ready, inArray(t.id, remaining)))
		.returning({
			id: t.id,
			description: t.description,
			merchantId: t.merchantId,
			bookingDate: t.bookingDate,
			currency: t.currency,
			bankDetails: t.bankDetails,
			merchantName: t.merchantName,
			counterpartyName: t.counterpartyName,
			attempts: t.aiAttempts,
			amountMinor: t.amountMinor,
			version,
		});
	if (!leased.length) return { ids: done, more: false };
	const merchants = leased.flatMap((r) => (r.merchantId ? [r.merchantId] : []));
	const prior = await db
		.select({
			merchantId: t.merchantId,
			categoryId: t.categoryId,
			amountMinor: t.amountMinor,
			currency: t.currency,
			description: t.description,
			bookingDate: t.bookingDate,
		})
		.from(t)
		.where(
			and(
				eq(t.userId, userId),
				eq(t.categorySource, "manual"),
				eq(t.status, "booked"),
				isNull(t.transferGroupId),
				ne(t.type, "transfer"),
				inArray(t.merchantId, merchants),
				inArray(
					t.categoryId,
					choices.map((c) => c.id),
				),
			),
		)
		.orderBy(sql`${t.bookingDate} desc`, t.id)
		.limit(4000);
	const index = new Map(choices.map((c, i) => [c.id, i]));
	const rows = leased.map((row) => {
		const counts = new Map<
			number,
			{
				category: number;
				count: number;
				sameAmount: number;
				samePurpose: number;
			}
		>();
		const purpose = normalizeDescription(row.description);
		for (const p of prior) {
			if (
				p.merchantId !== row.merchantId ||
				p.bookingDate > row.bookingDate ||
				Math.sign(p.amountMinor) !== Math.sign(row.amountMinor) ||
				!p.categoryId
			)
				continue;
			const category = index.get(p.categoryId);
			if (
				category === undefined ||
				choices[category].kind !== (row.amountMinor < 0 ? "expense" : "income")
			)
				continue;
			const entry = counts.get(category) ?? {
				category,
				count: 0,
				sameAmount: 0,
				samePurpose: 0,
			};
			entry.count++;
			if (p.amountMinor === row.amountMinor && p.currency === row.currency)
				entry.sameAmount++;
			if (purpose && normalizeDescription(p.description) === purpose)
				entry.samePurpose++;
			counts.set(category, entry);
		}
		return {
			...row,
			history: [...counts.values()]
				.sort(
					(a, b) =>
						b.samePurpose - a.samePurpose ||
						b.sameAmount - a.sameAmount ||
						b.count - a.count,
				)
				.slice(0, 5),
		};
	});
	const reasons = new Map<number, FilingReason>();
	let picks: Map<number, string | number>;
	const request = classificationRequest(rows, choices);
	let answer: string | undefined;
	try {
		answer = await automaticTurn(userId, request);
		picks = classificationPicks(answer, rows, choices, reasons);
	} catch (error) {
		const aiReason: FilingReason =
			answer !== undefined
				? "invalid_response"
				: error instanceof CopilotOperationBusyError
					? "busy"
					: "transport_error";
		// Infrastructure failures leave the lease intact and do not exhaust a review.
		await db
			.update(t)
			.set({ aiReason })
			.where(
				and(
					eligible(userId),
					or(
						...rows.map((row) =>
							and(eq(t.id, row.id), sql`xmin::text = ${row.version}`),
						),
					),
				),
			);
		return { ids: done, more: false };
	}
	const applied = await db.transaction(async (tx) => {
		const result: string[] = [];
		if ([...picks.values()].some((pick) => typeof pick === "string"))
			await lockCategoryCreation(userId, tx);
		const current = await tx
			.select({
				id: categories.id,
				name: categories.name,
				kind: categories.kind,
				version,
			})
			.from(categories)
			.where(eq(categories.userId, userId))
			.for("share");
		const versions = new Map(current.map((c) => [c.id, c.version]));
		const byName = new Map(
			current.map((c) => [c.kind + ":" + slugify(c.name), c.id]),
		);
		for (const [index, row] of rows.entries()) {
			const pick = picks.get(index);
			const choice = typeof pick === "number" ? choices[pick] : undefined;
			const guard = and(
				eligible(userId),
				eq(t.id, row.id),
				sql`xmin::text = ${row.version}`,
			);
			let categoryId: string | undefined;
			if (typeof pick === "string") {
				const kind = row.amountMinor < 0 ? "expense" : "income";
				const [locked] = await tx
					.select({ id: t.id })
					.from(t)
					.where(guard)
					.for("update");
				if (!locked) continue;
				const key = kind + ":" + slugify(pick);
				categoryId = byName.get(key);
				if (!categoryId) {
					const category = await createCategory(
						userId,
						{ name: pick, kind },
						tx,
					);
					categoryId = category.id;
					byName.set(key, categoryId);
				}
			} else if (choice) {
				if (versions.get(choice.id) !== choice.version) continue;
				categoryId = choice.id;
			}
			const delay = [60, 1440][row.attempts];
			const updated = await tx
				.update(t)
				.set({
					aiReason: reasons.get(index),
					aiAttempts: row.attempts + 1,
					aiReviewedAt: new Date(),
					aiReviewed: Boolean(categoryId) || delay === undefined,
					aiRetryAt:
						categoryId || delay === undefined
							? null
							: new Date(Date.now() + delay * 60000),
					...(categoryId
						? {
								categoryId,
								categorySource: "ai" as const,
								offlineFiled: offline,
							}
						: {}),
				})
				.where(guard)
				.returning({ id: t.id });
			if (categoryId && updated.length) result.push(row.id);
		}
		return result;
	});
	done.push(...applied);
	return { ids: done, more: ids.length === batchSize };
}
