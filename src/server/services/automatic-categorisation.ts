import { createHmac } from "node:crypto";
import { and, eq, inArray, isNull, lt, ne, or, sql } from "drizzle-orm";
import {
	classificationPicks,
	classificationRequest,
	type FilingReason,
} from "@/domain/automatic-categorisation";
import {
	companyName,
	evidenceType,
	genericCard,
} from "@/domain/filing-evidence";
import { normalizeDescription, slugify } from "@/domain/normalize";
import { db } from "@/server/db";
import { categories, transactions as t } from "@/server/db/schema";
import { createCategory, lockCategoryCreation } from "./categories";
import { categoryReview, possibleTransfers } from "./categorisation";
import { automaticAccess, automaticTurn } from "./copilot";
import { CopilotOperationBusyError } from "./copilot-operation-lock";
import { fileReviewed } from "./desk";
import { researchCompanies, type Sector, sectors } from "./merchant-sector";
import { bankSyncInProgress } from "./sync-coalescing";
import { fileLocalTransfers } from "./transfer-evidence";

const batchSize = 20;
const version = sql<string>`xmin::text`;

function eligible(userId: string, retry = false) {
	return and(
		eq(t.userId, userId),
		eq(t.status, "booked"),
		ne(t.type, "transfer"),
		isNull(t.transferGroupId),
		isNull(t.categoryId),
		sql`${t.categorySource} is distinct from 'manual'`,
		retry ? undefined : eq(t.aiReviewed, false),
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

type RetryEntry = { id: string; version: string; sector?: Sector };
export async function retryWithEvidence(userId: string, entries: RetryEntry[]) {
	if (
		!entries.length ||
		entries.length > batchSize ||
		new Set(entries.map((e) => e.id)).size !== entries.length ||
		entries.some(
			(e) =>
				!e.id ||
				!/^\d+$/.test(e.version) ||
				(e.sector !== undefined && !sectors.includes(e.sector)),
		)
	)
		throw new Error("Invalid retry scope");
	return (await fileBatch(userId, true, entries)).ids;
}

async function fileBatch(
	userId: string,
	offline: boolean,
	retry?: RetryEntry[],
) {
	const ready = and(
		eligible(userId, !!retry),
		retry
			? and(
					sql`(${t.aiReviewed} or ${t.aiAttempts}>0)`,
					inArray(t.aiReason, [
						"abstained",
						"no_evidence",
						"invalid_choice",
						"invalid_label",
						"duplicate",
						"card_review",
						"possible_transfer",
						"transfer_review",
					]),
					or(
						...retry.map((e) =>
							and(eq(t.id, e.id), sql`xmin::text = ${e.version}`),
						),
					),
				)
			: or(isNull(t.aiRetryAt), lt(t.aiRetryAt, new Date())),
	);
	const candidates = await db
		.select({ id: t.id, version })
		.from(t)
		.where(ready)
		.orderBy(sql`coalesce(${t.aiRetryAt}, ${t.createdAt})`, t.id)
		.limit(batchSize);
	if (!candidates.length || (await bankSyncInProgress(userId)))
		return { ids: [], more: false };
	const ids = candidates.map((r) => r.id);
	const local = await fileLocalTransfers(userId, ids, ready, offline);
	const pending = ids.filter((id) => !local.handled.has(id));
	if (!pending.length)
		return { ids: local.done, more: ids.length === batchSize };
	const review = await categoryReview(userId, { ids: pending });
	const versions = new Map(candidates.map((c) => [c.id, c.version]));
	const filed = await fileReviewed(userId, review, offline, versions);
	const done = [...local.done, ...filed.transactionIds];
	const open = [...review.uncertain, ...review.unknown];
	const conflicts = open.filter((r) => r.purposeConflict);
	if (conflicts.length)
		await db
			.update(t)
			.set({
				aiReviewed: true,
				aiReason: "purpose_conflict",
				aiReviewedAt: new Date(),
				aiRetryAt: null,
			})
			.where(
				and(
					ready,
					or(
						...conflicts.map((r) =>
							and(eq(t.id, r.id), sql`xmin::text=${versions.get(r.id)}`),
						),
					),
				),
			);
	const remaining = open.filter((r) => !r.purposeConflict).map((r) => r.id);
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
		.set({
			aiRetryAt: new Date(Date.now() + 15 * 60_000),
			aiReviewed: false,
			aiReason: null,
		})
		.where(and(ready, inArray(t.id, remaining)))
		.returning({
			id: t.id,
			description: t.description,
			merchantId: t.merchantId,
			counterpartyIban: t.counterpartyIban,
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
	const merchants = leased.flatMap((r) =>
		r.merchantId && !genericCard(r.merchantName) ? [r.merchantId] : [],
	);
	const hints = new Map(retry?.map((e) => [e.id, e.sector]));
	const publicSectors = await researchCompanies(
		leased
			.filter(
				(r) =>
					!hints.get(r.id) &&
					!r.bankDetails?.merchantCategoryCode &&
					!["statement", "closure"].includes(evidenceType(r)),
			)
			.map((r) => ({ ...r, merchantName: null })),
	);
	const prior = await db
		.select({
			merchantId: t.merchantId,
			counterpartyIban: t.counterpartyIban,
			counterpartyName: t.counterpartyName,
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
				inArray(t.categorySource, ["manual", "rule", "recurring"]),
				eq(t.status, "booked"),
				isNull(t.transferGroupId),
				ne(t.type, "transfer"),
				or(
					inArray(t.merchantId, merchants),
					inArray(
						t.counterpartyIban,
						leased.flatMap((r) =>
							r.counterpartyIban ? [r.counterpartyIban] : [],
						),
					),
					inArray(
						t.counterpartyName,
						leased.flatMap((r) =>
							r.counterpartyName && !genericCard(r.counterpartyName)
								? [r.counterpartyName]
								: [],
						),
					),
					inArray(
						t.description,
						leased.map((r) => r.description),
					),
				),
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
		const company = companyName(row);
		const identity = genericCard(row.merchantName)
			? company
			: row.counterpartyIban || row.counterpartyName || row.merchantName;
		const party =
			identity && !genericCard(identity)
				? createHmac("sha256", process.env.BETTER_AUTH_SECRET ?? userId)
						.update("fortuna-party:" + userId + ":")
						.update(identity.trim().toLowerCase())
						.digest("hex")
						.slice(0, 12)
				: undefined;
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
			const sameCompany =
				company &&
				company.toLowerCase() ===
					companyName({ ...p, merchantName: null })?.toLowerCase();
			const sameParty =
				!genericCard(row.merchantName) &&
				((row.counterpartyIban &&
					p.counterpartyIban === row.counterpartyIban) ||
					(row.counterpartyName &&
						!genericCard(row.counterpartyName) &&
						p.counterpartyName === row.counterpartyName) ||
					(row.merchantId && row.merchantId === p.merchantId));
			if (
				!(sameCompany || sameParty) ||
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
			party,
			sector: hints.get(row.id) ?? publicSectors.get(companyName(row) ?? ""),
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
	if (await bankSyncInProgress(userId)) return { ids: done, more: false };
	const card = await db.query.accounts.findFirst({
		where: (a, { and, eq }) =>
			and(
				eq(a.userId, userId),
				eq(a.isActive, true),
				eq(a.type, "credit_card"),
			),
		columns: { id: true },
	});
	const possible = await possibleTransfers(
		userId,
		leased.map((r) => r.id),
	);
	for (const [i, row] of rows.entries()) {
		const kind = evidenceType(row);
		if (kind === "closure" || possible.has(row.id)) {
			picks.delete(i);
			reasons.set(i, "possible_transfer");
		} else if (kind === "statement") {
			if (!card && row.amountMinor < 0) {
				picks.set(i, "Kreditkartenausgaben");
				reasons.set(i, "card_expense");
			} else {
				picks.delete(i);
				reasons.set(i, "card_review");
			}
		} else if (row.sector && picks.has(i)) reasons.set(i, "sector_filed");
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
						"ai",
					);
					categoryId = category.id;
					byName.set(key, categoryId);
				}
			} else if (choice) {
				if (versions.get(choice.id) !== choice.version) continue;
				categoryId = choice.id;
			}
			const delay =
				retry ||
				["card_review", "possible_transfer"].includes(reasons.get(index) ?? "")
					? undefined
					: [60, 1440][row.attempts];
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
