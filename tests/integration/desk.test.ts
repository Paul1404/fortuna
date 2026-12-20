import {
	fileAutomatically,
	retryWithEvidence,
} from "@/server/services/automatic-categorisation";
import { categoryReview } from "@/server/services/categorisation";
import { automaticAccess, automaticTurn } from "@/server/services/copilot";
import { withCopilotOperationLock } from "@/server/services/copilot-operation-lock";

vi.mock("@/server/services/copilot", () => ({
	automaticAccess: vi.fn(),
	automaticTurn: vi.fn(),
}));

import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { addDays, todayIso } from "@/domain/dates";
import { db, pool } from "@/server/db";
import { user } from "@/server/db/auth-schema";
import { bankConnections, merchants, transactions } from "@/server/db/schema";
import { createAccount } from "@/server/services/accounts";
import { createCategory } from "@/server/services/categories";
import {
	acceptFilings,
	deskToday,
	fileCertain,
	pendingFilings,
	unfile,
} from "@/server/services/desk";
import { currentNetWorth } from "@/server/services/net-worth";
import { withBankConnectionLock } from "@/server/services/sync-coalescing";
import {
	insertTransactions,
	updateTransaction,
} from "@/server/services/transactions";

const d =
	process.env.FORTUNA_INTEGRATION_TEST === "1" ? describe : describe.skip;

d("Hr. Körner's desk", () => {
	const userId = `it-${randomUUID()}`;
	let bread = "";
	let fuel = "";
	let other = "";
	let kraus: string[] = [];
	let aral: string[] = [];
	let unknown = "";
	let filed: string[] = [];

	const row = async (id: string) => {
		const [found] = await db
			.select({
				categoryId: transactions.categoryId,
				categorySource: transactions.categorySource,
			})
			.from(transactions)
			.where(eq(transactions.id, id));
		return found;
	};

	beforeAll(async () => {
		await db.insert(user).values({
			id: userId,
			name: "Desk Test",
			email: `${userId}@example.invalid`,
		});
		const account = await createAccount(userId, {
			name: "Giro",
			type: "current",
			currency: "EUR",
		});
		bread = (await createCategory(userId, { name: "Brot" })).id;
		fuel = (await createCategory(userId, { name: "Tanken" })).id;
		other = (await createCategory(userId, { name: "Sonstiges Test" })).id;
		const today = todayIso();
		const booking = (
			days: number,
			amountMinor: number,
			counterpartyName: string,
			description: string,
		) => ({
			bookingDate: addDays(today, -days),
			amountMinor,
			currency: "EUR",
			description,
			counterpartyName,
		});
		const result = await insertTransactions(
			userId,
			account.id,
			[
				booking(40, -350, "Bäckerei Kraus", "Kartenzahlung 1"),
				booking(30, -420, "Bäckerei Kraus", "Kartenzahlung 2"),
				booking(20, -380, "Bäckerei Kraus", "Kartenzahlung 3"),
				booking(10, -510, "Bäckerei Kraus", "Kartenzahlung 4"),
				booking(15, -6_500, "Aral Tankstelle", "Tankstelle 1"),
				booking(5, -7_200, "Aral Tankstelle", "Tankstelle 2"),
				booking(3, -9_900, "Niemand Bekanntes", "Einmalig"),
			],
			{ importSource: "test" },
		);
		const [k1, k2, k3, k4, a1, a2, u] = result.inserted;
		kraus = [k1, k2, k3, k4];
		aral = [a1, a2];
		unknown = u;

		// The owner filed the first two Kraus bookings by hand: an unbroken
		// history that makes the next ones certain.
		await updateTransaction(userId, { id: k1, categoryId: bread });
		await updateTransaction(userId, { id: k2, categoryId: bread });
		// A booking the owner deliberately left open by hand stays theirs.
		await db
			.update(transactions)
			.set({ categoryId: null, categorySource: "manual" })
			.where(eq(transactions.id, k4));
		// And a merchant default for the petrol station.
		await db
			.update(merchants)
			.set({ defaultCategoryId: fuel })
			.where(
				and(
					eq(merchants.userId, userId),
					eq(merchants.name, "Aral Tankstelle"),
				),
			);
	});

	afterAll(async () => {
		await db.delete(user).where(eq(user.id, userId));
	});

	it("defers visible and deterministic filing while a bank read is still reconciling", async () => {
		const [bank] = await db
			.insert(bankConnections)
			.values({ userId, provider: "enable-banking", institutionName: "Test" })
			.returning();
		await withBankConnectionLock(userId, bank.id, async () => {
			expect(await fileAutomatically(userId)).toEqual([]);
			expect((await fileCertain(userId)).transactionIds).toEqual([]);
			expect(automaticTurn).not.toHaveBeenCalled();
		});
		await db.delete(bankConnections).where(eq(bankConnections.id, bank.id));
	});

	it("files what repeats the owner's own decisions, as auto", async () => {
		const result = await fileCertain(userId, true);
		expect(await pendingFilings(userId)).toHaveLength(3);
		expect(await pendingFilings("other")).toHaveLength(0);
		await acceptFilings(userId, [aral[1]]);
		expect(await pendingFilings(userId)).toHaveLength(2);
		filed = result.transactionIds;
		expect([...filed].sort()).toEqual([kraus[2], ...aral].sort());
		expect(result.count).toBe(3);
		expect(result.summary).toEqual([
			"Aral Tankstelle → Tanken (2)",
			"Bäckerei Kraus → Brot (1)",
		]);
		expect(await row(kraus[2])).toEqual({
			categoryId: bread,
			categorySource: "auto",
		});
		expect(await row(aral[0])).toEqual({
			categoryId: fuel,
			categorySource: "auto",
		});
		// A guess is not filed.
		expect(await row(unknown)).toEqual({
			categoryId: null,
			categorySource: null,
		});
	});

	it("never touches a manual row", async () => {
		expect(await row(kraus[0])).toEqual({
			categoryId: bread,
			categorySource: "manual",
		});
		expect(await row(kraus[3])).toEqual({
			categoryId: null,
			categorySource: "manual",
		});
	});

	it("is idempotent", async () => {
		const again = await fileCertain(userId);
		expect(again).toEqual({ count: 0, transactionIds: [], summary: [] });
	});

	it("undoes only the rows still exactly as he filed them", async () => {
		// The owner corrects one; a rule later claims another.
		await updateTransaction(userId, { id: aral[0], categoryId: other });
		await db
			.update(transactions)
			.set({ categorySource: "rule" })
			.where(eq(transactions.id, aral[1]));

		expect(await unfile("another-owner", filed)).toEqual({ cleared: 0 });
		const result = await unfile(userId, filed);
		expect(result).toEqual({ cleared: 1 });
		expect(await row(kraus[2])).toEqual({
			categoryId: null,
			categorySource: "manual",
		});
		expect(await row(aral[0])).toEqual({
			categoryId: other,
			categorySource: "manual",
		});
		expect(await row(aral[1])).toEqual({
			categoryId: fuel,
			categorySource: "rule",
		});
		expect(await unfile(userId, filed)).toEqual({ cleared: 0 });
	});

	it("keeps an undone filing open across visits", async () => {
		expect((await fileCertain(userId)).transactionIds).toEqual([]);
	});
	it("assembles a desk whose liquidity reconciles with net worth", async () => {
		const [desk, worth] = await Promise.all([
			deskToday(userId),
			currentNetWorth(userId),
		]);
		const total = Object.values(desk.liquidity.totals).reduce(
			(sum, value) => sum + value,
			0,
		);
		expect(total).toBe(worth.totalAssetsMinor);
		expect(desk.baseCurrency).toBe(worth.baseCurrency);
		const review = desk.tasks.find((task) => task.key === "review_bookings");
		// The unknown booking, the undone filing and Kraus 4 are open.

		expect(review?.title).toBe("3 Buchungen ohne Kategorie");
		// Without a depot there is nothing to buy into, so no "Freies Geld",
		// and no plan task exists any more.
		expect(desk.tasks.map((task) => task.key)).toEqual(["review_bookings"]);
	});

	it("protects manual, concurrent and undone decisions while draining the backlog", async () => {
		vi.mocked(automaticAccess).mockResolvedValue(false);
		expect(await fileAutomatically(userId)).toEqual([]);
		expect(automaticTurn).not.toHaveBeenCalled();
		vi.mocked(automaticAccess).mockResolvedValue(true);
		vi.mocked(automaticTurn).mockImplementationOnce(async (_, input) => {
			const { categories, bookings } = JSON.parse(input.prompt);
			expect(bookings).toHaveLength(1);
			expect(await fileAutomatically(userId)).toEqual([]);
			return JSON.stringify([
				{
					row: 0,
					category: categories.findIndex(
						(c: { name: string }) => c.name === "Brot",
					),
					certain: true,
				},
			]);
		});
		expect(await fileAutomatically(userId, true)).toEqual([unknown]);
		expect(await pendingFilings(userId)).toMatchObject([{ id: unknown }]);
		expect(await row(unknown)).toEqual({
			categorySource: "ai",
			categoryId: bread,
		});
		expect(await unfile(userId, [unknown])).toEqual({ cleared: 1 });
		expect(await fileAutomatically(userId)).toEqual([]);
		expect(automaticTurn).toHaveBeenCalledTimes(1);
	});
	it("discards a stale answer and leaves ambiguity for review", async () => {
		const account = await createAccount(userId, {
			name: "Test",
			type: "current",
			currency: "EUR",
		});
		const { inserted } = await insertTransactions(
			userId,
			account.id,
			["Laden", "Shop", "Kiosk", "Buchladen", "Drogerie"].map(
				(description, i) => ({
					bookingDate: todayIso(),
					amountMinor: -100 - i,
					currency: "EUR",
					description,
				}),
			),
			{ importSource: "test" },
		);
		await db
			.update(transactions)
			.set({ type: "transfer" })
			.where(eq(transactions.id, inserted[3]));
		await db
			.update(transactions)
			.set({ status: "pending" })
			.where(eq(transactions.id, inserted[4]));
		let count = 0;
		vi.mocked(automaticTurn).mockImplementationOnce(async (_, input) => {
			const { bookings } = JSON.parse(input.prompt);
			count = bookings.length;
			await updateTransaction(userId, { id: inserted[0], categoryId: other });
			await db
				.update(transactions)
				.set({ description: "Changed" })
				.where(eq(transactions.id, inserted[1]));
			return JSON.stringify(
				bookings
					.filter((b: { description: string }) => b.description !== "Kiosk")
					.map((b: { row: number }) => ({
						row: b.row,
						category: 0,
						certain: true,
					})),
			);
		});
		expect(await fileAutomatically(userId)).toEqual([]);
		expect(count).toBe(3);
		expect((await row(inserted[0]))?.categorySource).toBe("manual");
		for (const id of inserted.slice(1))
			expect((await row(id))?.categoryId).toBeNull();
		// Changed evidence reopens just the stale row immediately.
		vi.mocked(automaticTurn).mockResolvedValueOnce("[]");
		expect(await fileAutomatically(userId)).toEqual([]);
		expect(automaticTurn).toHaveBeenCalledTimes(2);
	});
	it("backs off a failed turn without losing the open booking", async () => {
		const account = await createAccount(userId, {
			name: "Fehler",
			type: "current",
			currency: "EUR",
		});
		const { inserted } = await insertTransactions(
			userId,
			account.id,
			[
				{
					bookingDate: todayIso(),
					amountMinor: -410,
					currency: "EUR",
					description: "Obstladen",
				},
			],
			{ importSource: "test" },
		);
		vi.mocked(automaticAccess).mockResolvedValue(true);
		vi.mocked(automaticTurn).mockRejectedValueOnce(new Error("unavailable"));
		expect(await fileAutomatically(userId)).toEqual([]);
		expect(await fileAutomatically(userId)).toEqual([]);
		expect(automaticTurn).toHaveBeenCalledTimes(1);
		expect((await row(inserted[0]))?.categoryId).toBeNull();
		const where = eq(transactions.id, inserted[0]);
		expect(await db.query.transactions.findFirst({ where })).toMatchObject({
			aiReason: "transport_error",
			aiAttempts: 0,
		});
		await db
			.update(transactions)
			.set({ aiRetryAt: new Date(0) })
			.where(where);
		vi.mocked(automaticTurn).mockResolvedValueOnce("broken");
		await fileAutomatically(userId);
		expect(await db.query.transactions.findFirst({ where })).toMatchObject({
			aiReason: "invalid_response",
			aiAttempts: 0,
		});
		await db
			.update(transactions)
			.set({ bankDetails: { merchantCategoryCode: "5411" } })
			.where(where);
		expect(await db.query.transactions.findFirst({ where })).toMatchObject({
			aiReason: null,
			aiRetryAt: null,
		});
	});
	it("gives a chat on another database session priority", async () => {
		const controller = new AbortController();
		let ready!: () => void;
		const started = new Promise<void>((resolve) => {
			ready = resolve;
		});
		const background = withCopilotOperationLock(
			userId,
			() =>
				new Promise<void>((resolve) => {
					controller.signal.addEventListener("abort", () => resolve());
					ready();
				}),
			controller,
		);
		await started;
		await expect(
			withCopilotOperationLock(userId, async () => 42, "chat"),
		).resolves.toBe(42);
		await background;
		expect(controller.signal.aborted).toBe(true);
	});
});

d("Offline category queue", () => {
	const id = randomUUID();
	afterAll(async () => {
		await db.delete(user).where(eq(user.id, id));
	});
	it("drains 44 bookings in one run, reuses labels and limits retries until evidence changes", async () => {
		await db
			.insert(user)
			.values({ id, name: "Demo", email: `${id}@example.invalid` });
		const account = await createAccount(id, {
			name: "Test",
			currency: "EUR",
			type: "current",
		});
		const { inserted } = await insertTransactions(
			id,
			account.id,
			Array.from({ length: 44 }, (_, i) => ({
				bookingDate: addDays(todayIso(), -i),
				amountMinor: i === 1 ? 1500 : -300 - i,
				currency: "EUR",
				description: i === 0 ? "Unklar" : i === 1 ? "Honorar" : "Klavierstunde",
				counterpartyName: `Studio ${String.fromCharCode(65 + (i % 15))} GmbH`,
			})),
			{ importSource: "test" },
		);
		const sizes: number[] = [];
		vi.mocked(automaticAccess).mockResolvedValue(true);
		vi.mocked(automaticTurn).mockImplementation(async (_, input) => {
			const { bookings } = JSON.parse(input.prompt);
			sizes.push(bookings.length);
			return JSON.stringify(
				bookings
					.filter((b: { description: string }) => b.description !== "Unklar")
					.map((b: { row: number; kind: string }) => ({
						row: b.row,
						newCategory:
							b.kind === "income" ? "Nebeneinkünfte" : "Musikunterricht",
						certain: true,
					})),
			);
		});
		expect((await deskToday(id)).filing.automatic).toBe(44);
		expect(await fileAutomatically(id, true)).toHaveLength(43);
		expect(sizes).toEqual([20, 20, 4]);
		const labels = await db.query.categories.findMany({
			where: (c, { eq }) => eq(c.userId, id),
		});
		expect(labels.map((c) => [c.name, c.kind]).sort()).toEqual([
			["Musikunterricht", "expense"],
			["Nebeneinkünfte", "income"],
		]);
		const records = await db
			.select()
			.from(transactions)
			.where(eq(transactions.userId, id));
		expect(records.every((r) => r.aiReviewedAt && r.aiAttempts === 1)).toBe(
			true,
		);
		expect(records.filter((r) => r.offlineFiled)).toHaveLength(43);
		expect(records.filter((r) => r.aiReason === "filed")).toHaveLength(43);
		expect(records.find((r) => !r.categoryId)?.aiReason).toBe("abstained");
		const open = eq(transactions.id, inserted[0]);
		for (let i = 0; i < 2; i++) {
			await db
				.update(transactions)
				.set({ aiRetryAt: new Date(0) })
				.where(open);
			await fileAutomatically(id, true);
		}
		await fileAutomatically(id, true);
		expect(sizes).toEqual([20, 20, 4, 1, 1]);
		expect((await deskToday(id)).filing.automatic).toBe(0);
		await createCategory(id, { name: "Unterricht" });
		expect((await deskToday(id)).filing.automatic).toBe(1);
	});
});
d("Automatic filing evidence", () => {
	const id = randomUUID();
	afterAll(async () => {
		await db.delete(user).where(eq(user.id, id));
	});
	it("shares manual pattern counts without prior text or AI feedback", async () => {
		await db
			.insert(user)
			.values({ id, name: "Demo", email: id + "@example.invalid" });
		const account = await createAccount(id, {
			name: "Demo",
			currency: "EUR",
			type: "current",
		});
		const label = await createCategory(id, {
			name: "Lebensmittel",
			kind: "expense",
		});
		const { inserted } = await insertTransactions(
			id,
			account.id,
			["Einkauf", "PrivatePreviousText", "Einkauf"].map((description, i) => ({
				bookingDate: addDays(todayIso(), i - 3),
				description,
				counterpartyName: "REWE CITY",
				currency: "EUR",
				amountMinor: -499,
			})),
			{ importSource: "test" },
		);
		await updateTransaction(id, { id: inserted[0], categoryId: label.id });
		await db
			.update(transactions)
			.set({ categoryId: label.id, categorySource: "ai" })
			.where(eq(transactions.id, inserted[1]));
		vi.mocked(automaticAccess).mockResolvedValue(true);
		let prompt = "";
		vi.mocked(automaticTurn).mockImplementationOnce(async (_, input) => {
			prompt = input.prompt;
			return '[{"row":0,"category":0}]';
		});
		expect(await fileAutomatically(id)).toEqual([inserted[2]]);
		expect(prompt).not.toContain("PrivatePreviousText");
		expect(JSON.parse(prompt).bookings[0].history).toEqual([
			{ category: 0, count: 1, sameAmount: 1, samePurpose: 1 },
		]);
	});
});
d("Scoped evidence retry", () => {
	const id = randomUUID();
	afterAll(async () => {
		await db.delete(user).where(eq(user.id, id));
	});
	it("reviews twelve synthetic cases once and wakes only matching rows on a new owner decision", async () => {
		await db
			.insert(user)
			.values({ id, name: "Demo", email: id + "@example.invalid" });
		const account = await createAccount(id, {
			name: "Test",
			type: "current",
			currency: "EUR",
		});
		const transfer = await createCategory(id, {
			name: "Kreditkartenabrechnung",
			kind: "transfer",
		});
		const descriptions = [
			"Mastercard Abrechnung",
			"Abrechnung Mastercard",
			"Karte",
			"Karte",
			"Auflösung Konto",
			"Kontoauflösung",
			"MAX-MUSTER MUSTER GMBH/ORT/DE",
			"EXAMPLE OHG/ORT/DE",
			"BK MUSTERSTADT BETRIEB/ORT/DE",
			"Shop",
			"Erika Beispiel",
			"Erika Beispiel",
		];
		const { inserted } = await insertTransactions(
			id,
			account.id,
			descriptions.map((description, i) => ({
				description,
				counterpartyName:
					i < 2
						? "Testbank"
						: i < 4 || (i >= 6 && i < 10)
							? "ABRECHNUNG KARTE"
							: i >= 10
								? "Erika Beispiel"
								: "Bank",
				bookingDate: todayIso(),
				amountMinor: i === 4 || i === 5 ? 100 + i : -100 - i,
				currency: "EUR",
			})),
			{ importSource: "test" },
		);
		const leased = await db
			.update(transactions)
			.set({ aiReviewed: true, aiAttempts: 3, aiReason: "abstained" })
			.where(eq(transactions.userId, id))
			.returning({ id: transactions.id, version: sql<string>`xmin::text` });
		const entries = leased.map((e) => ({
			...e,
			sector: (
				[
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					"Bekleidung",
					"Bekleidung",
					"Gastronomie",
					"Kaffee und Verpflegungsautomaten",
				] as const
			)[inserted.indexOf(e.id)],
		}));
		vi.mocked(automaticAccess).mockResolvedValue(true);
		let prompt = "";
		vi.mocked(automaticTurn).mockImplementationOnce(async (_, input) => {
			prompt = input.prompt;
			return JSON.stringify(
				JSON.parse(prompt).bookings.map(
					(b: { row: number; sector?: string }) => ({
						row: b.row,
						newCategory: b.sector ?? "Gastronomie",
					}),
				),
			);
		});
		const result = await retryWithEvidence(id, entries);
		expect(result.sort()).toEqual(
			[...inserted.slice(0, 2), ...inserted.slice(6, 10)].sort(),
		);
		expect(prompt).not.toContain("Erika");
		const bookings = JSON.parse(prompt).bookings;
		expect(
			bookings.find((b: { amountMinor: number }) => b.amountMinor === -110)
				.party,
		).toEqual(
			bookings.find((b: { amountMinor: number }) => b.amountMinor === -111)
				.party,
		);
		expect(await retryWithEvidence(id, entries)).toEqual([]);
		const records = await db.query.transactions.findMany({
			where: eq(transactions.userId, id),
		});
		expect(
			records.filter(
				(r) => r.aiReason === "card_expense" && r.categoryId !== transfer.id,
			),
		).toHaveLength(2);
		expect(
			records.filter(
				(r) => r.aiReason === "possible_transfer" && !r.categoryId,
			),
		).toHaveLength(2);
		expect(records.filter((r) => r.aiReason === "sector_filed")).toHaveLength(
			4,
		);
		const label = records.find(
			(r) => r.aiReason === "sector_filed",
		)?.categoryId;
		await updateTransaction(id, { id: inserted[10], categoryId: label });
		expect(
			(
				await db.query.transactions.findFirst({
					where: eq(transactions.id, inserted[11]),
				})
			)?.aiAttempts,
		).toBe(0);
		expect(
			(
				await db.query.transactions.findFirst({
					where: eq(transactions.id, inserted[4]),
				})
			)?.aiAttempts,
		).toBe(4);
	});
});
d("Local transfer evidence", () => {
	const id = randomUUID();
	afterAll(async () => {
		await db.delete(user).where(eq(user.id, id));
	});
	it("reuses manual transfer categories before model access and preserves undo", async () => {
		await db
			.insert(user)
			.values({ id, name: "Alex Beispiel", email: `${id}@example.invalid` });
		const account = await createAccount(id, {
			name: "Test",
			type: "current",
			currency: "EUR",
		});
		const iban = "DE00000000000000000001";
		await createAccount(id, {
			name: "Other",
			type: "current",
			currency: "EUR",
			iban,
		});
		const investment = await createCategory(id, {
			name: "Geldanlage",
			kind: "transfer",
		});
		const card = await createCategory(id, {
			name: "Kreditkartenabrechnung",
			kind: "transfer",
		});
		const pass = await createCategory(id, {
			name: "Durchlaufende Posten",
			kind: "transfer",
		});
		const base = {
			bookingDate: "2026-10-07",
			currency: "EUR",
			amountMinor: -100,
			description: "Rate Depot",
			counterpartyIban: "DE00000000000000000002",
		};
		const issuer = {
			...base,
			counterpartyName: "American Express Europe",
			description: "Lastschrift",
			counterpartyIban: "DE00000000000000000003",
		};
		const single = {
			...base,
			counterpartyName: "Erika Beispiel",
			description: "Erika Beispiel",
			amountMinor: 500,
			counterpartyIban: "DE00000000000000000004",
		};
		await insertTransactions(
			id,
			account.id,
			[
				...["2026-07-07", "2026-08-06", "2026-09-08"].flatMap((bookingDate) => [
					{ ...base, bookingDate, categoryId: investment.id },
					{ ...issuer, bookingDate, categoryId: card.id },
				]),
				{ ...single, bookingDate: "2026-09-01", categoryId: pass.id },
			],
			{ importSource: "test" },
		);
		const { inserted } = await insertTransactions(
			id,
			account.id,
			[
				base,
				{ ...issuer, counterpartyName: "Amex" },
				{
					...base,
					amountMinor: 222,
					description: "Kontoauflösung Beispiel Alex",
					counterpartyIban: iban,
				},
				single,
			],
			{ importSource: "test" },
		);
		const entries = await db
			.update(transactions)
			.set({ aiReviewed: true, aiAttempts: 3, aiReason: "no_evidence" })
			.where(and(eq(transactions.userId, id), sql`category_id is null`))
			.returning({ id: transactions.id, version: sql<string>`xmin::text` });
		expect(entries).toHaveLength(4);
		vi.mocked(automaticTurn).mockClear();
		expect(
			await retryWithEvidence(
				id,
				entries.map((e) => ({ ...e, version: "0" })),
			),
		).toEqual([]);
		const done = await retryWithEvidence(id, entries);
		expect(done.sort()).toEqual(inserted.slice(0, 3).sort());
		expect(automaticTurn).not.toHaveBeenCalled();
		const rows = await db.query.transactions.findMany({
			where: eq(transactions.userId, id),
		});
		const results = inserted.map((key) => rows.find((r) => r.id === key));
		expect(results.map((r) => r?.categoryId)).toEqual([
			investment.id,
			card.id,
			expect.any(String),
			null,
		]);
		expect(results.every((r) => r?.transferGroupId === null)).toBe(true);
		const review = await categoryReview(id, { ids: [inserted[3]] });
		expect(review.uncertain[0]?.suggestion).toMatchObject({
			categoryId: pass.id,
			certain: false,
		});
		expect(results[3]?.aiReason).toBe("transfer_review");
		expect(await unfile(id, done)).toEqual({ cleared: 3 });
		expect(await retryWithEvidence(id, entries)).toEqual([]);
	});
});
afterAll(async () => {
	await pool.end();
});

d("Purpose evidence", () => {
	const id = randomUUID();
	afterAll(async () => {
		await db.delete(user).where(eq(user.id, id));
	});
	it("files an unused label locally, wakes older rows on corrections, and leaves conflicts and undo alone", async () => {
		await db
			.insert(user)
			.values({ id, name: "Demo", email: id + "@example.invalid" });
		const account = await createAccount(id, {
			name: "Demo",
			currency: "EUR",
			type: "current",
		});
		const tax = await createCategory(id, {
			name: "Einkommensteuer Erstattung",
			kind: "income",
		});
		const first = await createCategory(id, {
			name: "Zuschuss",
			kind: "income",
		});
		const second = await createCategory(id, {
			name: "Vereinskasse",
			kind: "income",
		});
		const description = "Steuernummer 123 456 78901 Einkommensteuer Erstattung";
		const add = async (text: string, party: string, days: number) =>
			(
				await insertTransactions(
					id,
					account.id,
					[
						{
							description: text,
							bankDetails: { purpose: text },
							counterpartyName: party,
							bookingDate: addDays(todayIso(), -days),
							amountMinor: 900 + days,
							currency: "EUR",
						},
					],
					{ importSource: "test" },
				)
			).inserted[0];
		const direct = await add(description, "Beispielamt", 5);
		const turn = vi.mocked(automaticTurn).mockClear();
		vi.mocked(automaticAccess).mockResolvedValue(true);
		expect((await categoryReview(id)).certain[0]).toMatchObject({
			id: direct,
			suggestion: { categoryId: tax.id, source: "purpose" },
		});
		expect(await fileAutomatically(id, true)).toEqual([direct]);
		expect(await unfile(id, [direct])).toEqual({ cleared: 1 });
		const older = await add("Sommerfest Kostenanteil", "Demo Verein", 10);
		const later = await add("Sommerfestkostenanteil", "DEMO-VEREIN", 1);
		const get = () =>
			db.query.transactions.findFirst({ where: eq(transactions.id, older) });
		await db
			.update(transactions)
			.set({ aiReviewed: true, aiReason: "no_evidence", aiAttempts: 3 })
			.where(eq(transactions.id, older));
		await updateTransaction(id, { id: later, categoryId: first.id });
		expect(await get()).toMatchObject({ aiReviewed: false, aiAttempts: 0 });
		await updateTransaction(id, { id: later, categoryId: second.id });
		expect((await fileCertain(id)).transactionIds).toEqual([older]);
		expect((await get())?.categoryId).toBe(second.id);
		const alt = await add("Sommerfest Kostenanteil", "Demo Verein", 2);
		await updateTransaction(id, { id: alt, categoryId: first.id });
		const conflict = await add("Sommerfest Kostenanteil", "Demo Verein", 3);
		expect(await fileAutomatically(id)).toEqual([]);
		expect(
			await db.query.transactions.findFirst({
				where: eq(transactions.id, conflict),
			}),
		).toMatchObject({ aiReason: "purpose_conflict", categoryId: null });
		expect(turn).not.toHaveBeenCalled();
	});
});
