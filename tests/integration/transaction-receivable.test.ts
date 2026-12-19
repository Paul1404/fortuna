import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { db, pool } from "@/server/db";
import { user } from "@/server/db/auth-schema";
import { createAccount } from "@/server/services/accounts";
import { expireUnreportedPending } from "@/server/services/enable-banking";
import { exportReceivablesCsv } from "@/server/services/export";
import { commitCsv, previewCsv } from "@/server/services/import";
import { currentNetWorth, netWorthAt } from "@/server/services/net-worth";
import {
	createReceivableFromTransaction,
	finishReceivable,
	getReceivable,
	recordReceivableBalance,
	updateReceivable,
} from "@/server/services/receivables";
import {
	deleteTransaction,
	getTransaction,
	insertTransactions,
	textAlteredBehindFingerprint,
	updateTransaction,
} from "@/server/services/transactions";

const userId = `it-${randomUUID()}`;
beforeAll(async () => {
	await db
		.insert(user)
		.values({ id: userId, name: "Test", email: `${userId}@example.invalid` });
});
afterAll(async () => {
	await db.delete(user).where(eq(user.id, userId));
	await pool.end();
});

it("creates one dated receivable from a partial outflow even on concurrent clicks", async () => {
	const account = await createAccount(userId, {
		name: "Test",
		currency: "EUR",
		type: "current",
		openingBalanceMinor: 10000,
	});
	const input = {
		bookingDate: "2026-10-12",
		amountMinor: -10779,
		currency: "EUR",
		description: "Auslage",
		externalId: "test",
		bankDetails: { note: "Hinweis" },
		notes: "Eigene Notiz",
	};
	const { inserted } = await insertTransactions(userId, account.id, [input], {
		importSource: "test",
	});
	const request = {
		transactionId: inserted[0],
		name: "Auslage",
		debtorName: "Testperson",
		amountMinor: 5000,
	};
	const [first, second] = await Promise.all([
		createReceivableFromTransaction(userId, request),
		createReceivableFromTransaction(userId, request),
	]);
	expect(first.id).toBe(second.id);
	const receivable = await getReceivable(userId, first.id);
	expect(receivable.currency).toBe("EUR");
	expect(receivable.balances).toMatchObject([
		{ date: input.bookingDate, balanceMinor: 5000 },
	]);
	await insertTransactions(
		userId,
		account.id,
		[{ ...input, bankDetails: { reference: "RF123" } }],
		{ importSource: "test" },
	);
	const booking = await getTransaction(userId, inserted[0]);
	expect(booking).toMatchObject({
		amountMinor: -10779,
		notes: "Eigene Notiz",
		receivableId: first.id,
		bankDetails: { note: "Hinweis", reference: "RF123" },
	});
	await expect(
		createReceivableFromTransaction("another-user", request),
	).rejects.toMatchObject({ code: "NOT_FOUND" });
});

it("refuses inflow, zero and excessive amounts", async () => {
	const account = await createAccount(userId, {
		name: "Validation",
		currency: "EUR",
		type: "current",
		openingBalanceMinor: 0,
	});
	for (const [index, booking] of [
		{ amountMinor: -100, status: "pending" as const },
		{ amountMinor: 100, status: "booked" as const },
		{ amountMinor: -100, status: "booked" as const },
	].entries()) {
		const { inserted } = await insertTransactions(
			userId,
			account.id,
			[{ ...booking, bookingDate: "2026-10-14", description: `Test ${index}` }],
			{ importSource: "test" },
		);
		const request = {
			transactionId: inserted[0],
			name: "Test",
			debtorName: "Test",
			amountMinor: 101,
		};
		await expect(
			createReceivableFromTransaction(userId, request),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			createReceivableFromTransaction(userId, { ...request, amountMinor: 0 }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
	}
});

it("refreshes a placeholder from bank details without leaving a stale fingerprint", async () => {
	const account = await createAccount(userId, {
		name: "Detail refresh",
		currency: "EUR",
		type: "current",
	});
	const original = {
		bookingDate: "2026-10-14",
		amountMinor: -1000,
		description: "Ohne Verwendungszweck",
		externalId: "refresh-test",
	};
	const { inserted } = await insertTransactions(
		userId,
		account.id,
		[original],
		{ importSource: "provider:enable-banking" },
	);
	await insertTransactions(
		userId,
		account.id,
		[
			{
				...original,
				description: "Buchhandlung",
				bankDetails: { note: "Kartenzahlung Buchhandlung" },
			},
		],
		{ importSource: "provider:enable-banking" },
	);
	const booking = await getTransaction(userId, inserted[0]);
	expect(booking.description).toBe("Buchhandlung");
	expect(textAlteredBehindFingerprint(booking)).toBe(false);
});

it("keeps a pending claim out of net worth until the bank books it at the actual date", async () => {
	const account = await createAccount(userId, {
		name: "Pending",
		currency: "EUR",
		type: "current",
	});
	const input = {
		bookingDate: "2026-10-10",
		amountMinor: -1000,
		status: "pending" as const,
		description: "Pending Auslage",
		externalId: "pending-claim",
	};
	const { inserted } = await insertTransactions(userId, account.id, [input], {
		importSource: "provider:enable-banking",
	});
	const before = await currentNetWorth(userId);
	const claim = await createReceivableFromTransaction(userId, {
		transactionId: inserted[0],
		name: "Auslage",
		debtorName: "Test",
		amountMinor: 1000,
	});
	expect(claim.sourceStatus).toBe("pending");
	const invalidEdit = {
		id: claim.id,
		isActive: false,
		settledAt: "2026-10-10",
	};
	await expect(updateReceivable(userId, invalidEdit)).rejects.toThrow();
	expect(
		await updateReceivable(userId, { id: claim.id, notes: "Test" }),
	).toMatchObject({
		isActive: true,
		settledAt: null,
		currentBalanceMinor: 1000,
		sourceStatus: "pending",
	});
	expect((await getReceivable(userId, claim.id)).balances).toHaveLength(0);
	expect((await currentNetWorth(userId)).receivablesMinor).toBe(
		before.receivablesMinor,
	);
	await expect(
		recordReceivableBalance(userId, {
			receivableId: claim.id,
			date: "2026-10-10",
			balanceMinor: 0,
		}),
	).rejects.toMatchObject({ code: "BAD_REQUEST" });
	const past = await netWorthAt(userId, "2026-10-11");
	await insertTransactions(
		userId,
		account.id,
		[
			{
				...input,
				status: "booked",
				bookingDate: "2026-10-12",
				amountMinor: -900,
			},
		],
		{ importSource: "provider:enable-banking" },
	);
	const confirmed = await getReceivable(userId, claim.id);
	expect(confirmed.sourceStatus).toBe("confirmed");
	await expect(finishReceivable(userId, claim.id)).rejects.toThrow();
	expect(confirmed.balances).toMatchObject([
		{ date: "2026-10-12", balanceMinor: 900 },
	]);
	expect((await currentNetWorth(userId)).receivablesMinor).toBe(
		before.receivablesMinor + 900,
	);
	expect((await netWorthAt(userId, "2026-10-11")).receivablesMinor).toBe(
		past.receivablesMinor,
	);
});
it("confirms a partial pending claim when the owner marks the debit booked", async () => {
	const account = await createAccount(userId, {
		name: "Manual status",
		currency: "EUR",
		type: "current",
	});
	const { inserted } = await insertTransactions(
		userId,
		account.id,
		[
			{
				bookingDate: "2026-10-12",
				amountMinor: -1000,
				status: "pending",
				description: "Auslage",
			},
		],
		{ importSource: "test" },
	);
	const claim = await createReceivableFromTransaction(userId, {
		transactionId: inserted[0],
		name: "Auslage",
		debtorName: "Test",
		amountMinor: 500,
	});
	await updateTransaction(userId, {
		id: inserted[0],
		status: "booked",
		bookingDate: "2026-10-14",
	});
	expect((await getReceivable(userId, claim.id)).balances).toMatchObject([
		{ date: "2026-10-14", balanceMinor: 500 },
	]);
});
it("keeps removed pending claims visible but outside net worth, for deletion and bank expiry", async () => {
	const account = await createAccount(userId, {
		name: "Cancelled",
		currency: "EUR",
		type: "current",
	});
	for (const [index, remove] of [true, false].entries()) {
		const { inserted } = await insertTransactions(
			userId,
			account.id,
			[
				{
					bookingDate: "2026-09-01",
					amountMinor: -1000,
					status: "pending",
					description: `Auslage ${index}`,
					externalId: `cancelled-${index}`,
				},
			],
			{ importSource: "provider:enable-banking" },
		);
		const claim = await createReceivableFromTransaction(userId, {
			transactionId: inserted[0],
			name: "Auslage",
			debtorName: "Test",
			amountMinor: 1000,
		});
		const before = await currentNetWorth(userId);
		if (remove) await deleteTransaction(userId, inserted[0]);
		else
			await expireUnreportedPending(
				account.id,
				[
					{
						bookingDate: "2026-10-14",
						amountMinor: -1,
						currency: "EUR",
						description: "Andere Buchung",
					},
				],
				"2026-08-01",
				"2026-10-14",
			);
		expect(await getReceivable(userId, claim.id)).toMatchObject({
			sourceStatus: "cancelled",
			sourceTransactionId: null,
			isActive: true,
			balances: [],
		});
		await finishReceivable(userId, claim.id);
		expect(await getReceivable(userId, claim.id)).toMatchObject({
			isActive: false,
			balances: [],
			currentBalanceMinor: 1000,
			settledAt: expect.any(String),
		});
		expect((await currentNetWorth(userId)).receivablesMinor).toBe(
			before.receivablesMinor,
		);
	}
});

it("keeps details and follows the final reference when a hold settles by content", async () => {
	const account = await createAccount(userId, {
		name: "Hotel",
		currency: "EUR",
		type: "current",
	});
	const meta = { importSource: "provider:enable-banking" };
	const payment = {
		bookingDate: "2026-10-12",
		amountMinor: -8500,
		description: "Hotel am See",
	};
	const { inserted } = await insertTransactions(
		userId,
		account.id,
		[
			{
				...payment,
				status: "pending",
				externalId: "hold",
				notes: "Dienstreise",
				bankDetails: { note: "Karte" },
			},
		],
		meta,
	);
	const booked = {
		...payment,
		externalId: "final",
		bankDetails: { reference: "RF123" },
	};
	expect(
		(await insertTransactions(userId, account.id, [booked], meta)).promoted,
	).toBe(1);
	expect(await getTransaction(userId, inserted[0])).toMatchObject({
		status: "booked",
		notes: "Dienstreise",
		bankDetails: { note: "Karte", reference: "RF123" },
	});
	expect(
		(
			await insertTransactions(
				userId,
				account.id,
				[{ ...booked, description: "Hotel am See Rechnung 123" }],
				meta,
			)
		).inserted,
	).toEqual([]);
});

it("preserves edited text and a consistent fingerprint when the final amount changes", async () => {
	const account = await createAccount(userId, {
		name: "Tankstelle",
		currency: "EUR",
		type: "current",
	});
	const meta = { importSource: "provider:enable-banking" };
	const payment = {
		bookingDate: "2026-10-12",
		amountMinor: -15000,
		description: "Reservierung",
		externalId: "card",
	};
	const { inserted } = await insertTransactions(
		userId,
		account.id,
		[{ ...payment, status: "pending" }],
		meta,
	);
	await updateTransaction(userId, {
		id: inserted[0],
		description: "Eigener Text",
	});
	await insertTransactions(
		userId,
		account.id,
		[{ ...payment, amountMinor: -7310, description: "Tankstelle" }],
		meta,
	);
	const result = await getTransaction(userId, inserted[0]);
	expect(result).toMatchObject({
		description: "Eigener Text",
		amountMinor: -7310,
		status: "booked",
	});
	expect(textAlteredBehindFingerprint(result)).toBe(false);
});

it("imports distinct SEPA rows with missing references once and resolves ambiguous dates from the sample", async () => {
	const account = await createAccount(userId, {
		name: "Giro",
		currency: "EUR",
		type: "current",
	});
	const content =
		"Datum;Betrag;Verwendungszweck;Referenz\n04/11/2026;-35,00;Verein;NOTPROVIDED\n24/11/2026;-15,00;Bücher;NOTPROVIDED";
	const input = { accountId: account.id, content, fileName: "umsatz.csv" };
	const preview = await previewCsv(userId, input);
	const request = {
		...input,
		mapping: {
			...preview.suggestedMapping,
			bookingDate: 0,
			description: 2,
			dateFormat: "dmy" as const,
		},
	};
	expect(await commitCsv(userId, request)).toMatchObject({
		importedRows: 2,
		errorRows: 0,
	});
	expect(await commitCsv(userId, request)).toMatchObject({
		importedRows: 0,
		duplicateRows: 2,
	});
	expect(preview.suggestedMapping.dateFormat).toBe("dmy");
});

it("does not promote a different hold when a booked reference conflicts with its fingerprint", async () => {
	const account = await createAccount(userId, {
		name: "Bahn",
		currency: "EUR",
		type: "current",
	});
	const meta = { importSource: "provider:enable-banking" };
	const payment = {
		bookingDate: "2026-10-12",
		amountMinor: -3500,
		description: "Fahrkarte",
		externalId: "settled",
	};
	const held = {
		...payment,
		externalId: "other",
		status: "pending" as const,
		bookingDate: "2026-10-13",
	};
	const { inserted } = await insertTransactions(
		userId,
		account.id,
		[payment, held],
		meta,
	);
	const result = await insertTransactions(
		userId,
		account.id,
		[{ ...payment, bookingDate: held.bookingDate }],
		meta,
	);
	expect(result.promoted).toBe(0);
	expect(await getTransaction(userId, inserted[1])).toMatchObject({
		status: "pending",
	});
});

it.each(["book", "delete", "expiry"])(
	"keeps a dismissed hold closed after %s and resync",
	async (action) => {
		const account = await createAccount(userId, {
			name: "Test",
			currency: "EUR",
			type: "current",
		});
		const payment = {
			bookingDate: "2026-10-12",
			amountMinor: -8500,
			description: "Hotel",
			externalId: "hold",
		};
		const meta = { importSource: "provider:enable-banking" };
		const {
			inserted: [transactionId],
		} = await insertTransactions(
			userId,
			account.id,
			[{ ...payment, status: "pending" }],
			meta,
		);
		const before = await currentNetWorth(userId);
		const claim = await createReceivableFromTransaction(userId, {
			transactionId,
			name: "Auslage",
			debtorName: "Test",
			amountMinor: 4000,
		});
		const other = {
			...payment,
			bookingDate: "2026-10-15",
			description: "Reise",
			externalId: "another",
			currency: "EUR",
		};
		if (action === "expiry") {
			await insertTransactions(userId, account.id, [other], meta);
			expect(await getReceivable(userId, claim.id)).toMatchObject({
				sourceStatus: "pending",
				isActive: true,
				sourceTransactionId: transactionId,
			});
		}
		await expect(finishReceivable("other", claim.id)).rejects.toThrow();
		const done = await finishReceivable(userId, claim.id);
		expect(done.settledAt).toEqual(expect.any(String));
		const [header, ...lines] = (await exportReceivablesCsv(userId)).split(
			"\r\n",
		);
		const cells = lines
			.find((line) => line.startsWith(`${claim.id},`))
			?.split(",");
		const field = (key: string) => cells?.[header.split(",").indexOf(key)];
		expect(field("erledigt_am")).toBe(done.settledAt);
		expect(field("beglichen_am")).toBe("");
		expect(field("aktuell_offen")).toBe("");
		expect(await getTransaction(userId, transactionId)).toMatchObject({
			...payment,
			status: "pending",
		});
		if (action === "expiry") {
			expect(
				await expireUnreportedPending(
					account.id,
					[other],
					"2026-10-01",
					"2026-11-30",
				),
			).toBe(1);
			expect(await getReceivable(userId, claim.id)).toMatchObject({
				sourceStatus: "cancelled",
				sourceTransactionId: null,
			});
		}
		if (action === "delete") await deleteTransaction(userId, transactionId);
		for (let i = 0; i < 2; i++)
			await insertTransactions(userId, account.id, [payment], meta);
		if (action === "book")
			expect(await getTransaction(userId, transactionId)).toMatchObject({
				status: "booked",
				receivableId: claim.id,
			});
		expect(await getReceivable(userId, claim.id)).toMatchObject({
			isActive: false,
			settledAt: done.settledAt,
			currentBalanceMinor: 4000,
			balances: [],
		});
		expect((await currentNetWorth(userId)).receivablesMinor).toBe(
			before.receivablesMinor,
		);
	},
);
