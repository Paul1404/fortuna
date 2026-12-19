import { and, desc, eq, inArray, isNull, lt, ne, or, sql } from "drizzle-orm";
import {
	classificationPicks,
	classificationRequest,
} from "@/domain/automatic-categorisation";
import { db } from "@/server/db";
import { categories, transactions as t } from "@/server/db/schema";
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
	const ready = and(
		eligible(userId),
		or(isNull(t.aiRetryAt), lt(t.aiRetryAt, new Date())),
	);
	const candidates = await db
		.select({ id: t.id })
		.from(t)
		.where(ready)
		.orderBy(desc(t.bookingDate), t.id)
		.limit(batchSize);
	if (!candidates.length || (await bankSyncInProgress(userId))) return [];
	const ids = candidates.map((r) => r.id);
	const review = await categoryReview(userId, { ids });
	const filed = await fileReviewed(userId, review, offline);
	const done = filed.transactionIds;
	const remaining = [...review.uncertain, ...review.unknown].map((r) => r.id);
	if (!remaining.length || !(await automaticAccess(userId))) return done;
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
		.orderBy(categories.sortOrder, categories.id)
		.limit(100);
	if (!choices.length) return done;
	const rows = await db
		.update(t)
		.set({ aiRetryAt: new Date(Date.now() + 15 * 60_000) })
		.where(and(ready, inArray(t.id, remaining)))
		.returning({
			id: t.id,
			description: t.description,
			merchantName: t.merchantName,
			amountMinor: t.amountMinor,
			version,
		});
	if (!rows.length) return done;
	try {
		const answer = await automaticTurn(
			userId,
			classificationRequest(rows, choices),
		);
		const picks = classificationPicks(answer, rows, choices);
		const applied = await db.transaction(async (tx) => {
			const result: string[] = [];
			const current = await tx
				.select({ id: categories.id, version })
				.from(categories)
				.where(
					and(
						eq(categories.userId, userId),
						inArray(
							categories.id,
							choices.map((c) => c.id),
						),
					),
				)
				.for("share");
			const versions = new Map(current.map((c) => [c.id, c.version]));
			for (const [index, row] of rows.entries()) {
				const indexOfChoice = picks.get(index);
				const choice =
					indexOfChoice === undefined ? undefined : choices[indexOfChoice];
				if (choice && versions.get(choice.id) !== choice.version) continue;
				const updated = await tx
					.update(t)
					.set({
						aiReviewed: true,
						aiRetryAt: null,
						...(choice
							? {
									categoryId: choice.id,
									categorySource: "ai" as const,
									offlineFiled: offline,
								}
							: {}),
					})
					.where(
						and(
							eligible(userId),
							eq(t.id, row.id),
							sql`xmin::text = ${row.version}`,
						),
					)
					.returning({ id: t.id });
				if (choice && updated.length) result.push(row.id);
			}
			return result;
		});
		done.push(...applied);
	} catch {
		// Busy, disconnected or invalid response. Leave the rows open until retry.
	}
	return done;
}
