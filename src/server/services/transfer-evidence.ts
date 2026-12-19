import { and, eq, inArray, isNotNull, type SQL, sql } from "drizzle-orm";
import { transferDecision } from "@/domain/transfer-evidence";
import { normalizeIban } from "@/domain/transfers";
import { db } from "@/server/db";
import { user } from "@/server/db/auth-schema";
import { accounts, categories, transactions as t } from "@/server/db/schema";
import { createCategory, lockCategoryCreation } from "./categories";

const fields = {
	id: t.id,
	accountId: t.accountId,
	currency: t.currency,
	amountMinor: t.amountMinor,
	description: t.description,
	merchantName: t.merchantName,
	counterpartyName: t.counterpartyName,
	counterpartyIban: t.counterpartyIban,
	bookingDate: t.bookingDate,
	bankDetails: t.bankDetails,
	categoryId: t.categoryId,
};

// Resolve before leasing so neither private history nor transfer choices enter a turn.
export async function fileLocalTransfers(
	userId: string,
	ids: string[],
	ready: SQL | undefined,
	offline: boolean,
) {
	return db.transaction(async (tx) => {
		const done: string[] = [];
		const handled = new Set<string>();
		await lockCategoryCreation(userId, tx);
		const rows = await tx
			.select(fields)
			.from(t)
			.where(
				and(
					eq(t.userId, userId),
					ready,
					inArray(t.id, ids),
					isNotNull(t.counterpartyIban),
				),
			)
			.for("update");
		if (!rows.length) return { done, handled };
		const [owner] = await tx
			.select({ name: user.name })
			.from(user)
			.where(eq(user.id, userId));
		const own = await tx
			.select({
				id: accounts.id,
				name: accounts.name,
				iban: accounts.iban,
				currency: accounts.currency,
			})
			.from(accounts)
			.where(and(eq(accounts.userId, userId), eq(accounts.isActive, true)))
			.for("share");
		const labels = await tx
			.select({
				id: categories.id,
				name: categories.name,
				kind: categories.kind,
			})
			.from(categories)
			.where(eq(categories.userId, userId))
			.for("share");
		const prior = await tx
			.select(fields)
			.from(t)
			.where(
				and(
					eq(t.userId, userId),
					eq(t.status, "booked"),
					eq(t.categorySource, "manual"),
					isNotNull(t.categoryId),
					inArray(
						sql`upper(regexp_replace(${t.counterpartyIban}, '[[:space:]]', '', 'g'))`,
						rows.map((r) => normalizeIban(r.counterpartyIban ?? "")),
					),
				),
			)
			.for("share");
		for (const row of rows) {
			const decision = transferDecision(row, owner.name, own, prior, labels);
			if (!decision) continue;
			handled.add(row.id);
			let categoryId: string | undefined;
			if (decision === "own") {
				let label = labels.find(
					(c) => c.kind === "transfer" && /^Umbuchung(en)?$/i.test(c.name),
				);
				if (!label) {
					label = await createCategory(
						userId,
						{ name: "Umbuchung", kind: "transfer" },
						tx,
						"ai",
					);
					labels.push(label);
				}
				categoryId = label.id;
			} else if (decision !== "review") categoryId = decision.id;
			await tx
				.update(t)
				.set({
					aiReviewed: true,
					aiReviewedAt: new Date(),
					aiRetryAt: null,
					aiReason: categoryId ? "transfer_history" : "transfer_review",
					...(categoryId
						? {
								categoryId,
								categorySource: "auto" as const,
								offlineFiled: offline,
							}
						: {}),
				})
				.where(eq(t.id, row.id));
			if (categoryId) done.push(row.id);
		}
		return { done, handled };
	});
}
