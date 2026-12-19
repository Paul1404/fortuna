import { and, eq, inArray, isNull, lt, ne, or, sql } from "drizzle-orm";
import {
	classificationPicks,
	classificationRequest,
} from "@/domain/automatic-categorisation";
import { slugify } from "@/domain/normalize";
import { db } from "@/server/db";
import { categories, transactions as t } from "@/server/db/schema";
import { createCategory, lockCategoryCreation } from "./categories";
import { categoryReview } from "./categorisation";
import { automaticAccess, automaticTurn } from "./copilot";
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
	const rows = await db
		.update(t)
		.set({ aiRetryAt: new Date(Date.now() + 15 * 60_000) })
		.where(and(ready, inArray(t.id, remaining)))
		.returning({
			id: t.id,
			description: t.description,
			merchantName: t.merchantName,
			counterpartyName: t.counterpartyName,
			attempts: t.aiAttempts,
			amountMinor: t.amountMinor,
			version,
		});
	if (!rows.length) return { ids: done, more: false };
	try {
		const answer = await automaticTurn(
			userId,
			classificationRequest(rows, choices),
		);
		const picks = classificationPicks(answer, rows, choices);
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
	} catch {
		// Busy, disconnected or invalid response. Leave the rows open until retry.
	}
	return { ids: done, more: false };
}
