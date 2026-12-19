import { expect, it } from "vitest";
import {
	classificationPicks,
	classificationRequest,
	type FilingReason,
} from "@/domain/automatic-categorisation";

const rows = Array.from({ length: 6 }, () => ({
	merchantName: "Bäcker a@test.example",
	description: "Einkauf DE89 3704 0044 0532 0130 00 Bestellnr123",
	amountMinor: -12345,
}));
const choices = [
	{ name: "Brot", kind: "expense" },
	{ name: "Lohn", kind: "income" },
];
it("includes signed minor units and omits identifiers", () => {
	const { prompt } = classificationRequest(rows, choices);
	expect(prompt).not.toMatch(/@|example|DE89|3704|Bestellnr/);
	expect(prompt).toContain("Bäcker");
	expect(JSON.parse(prompt).bookings[0].amountMinor).toBe(-12345);
});
it("requires a unique choice of the right direction", () => {
	const answer = [
		{ row: 0, category: 0 },
		{ row: 1, category: 1 },
		{ row: 2, category: 99 },
		{ row: 3, category: 0 },
		{ row: 3, category: 0 },
		{ row: 4, category: 0, certain: false },
	];
	expect([
		...classificationPicks(
			JSON.stringify(answer.map((a) => ({ certain: true, ...a }))),
			rows,
			choices,
		),
	]).toEqual([[0, 0]]);
	for (const text of ["{}", "invalid", " ".repeat(8193)])
		expect(() => classificationPicks(text, rows, choices)).toThrow();
});

it("accepts new German labels without letting the model set direction or repeat identifiers", () => {
	const pick = (newCategory: string, extra = {}) =>
		classificationPicks(
			JSON.stringify([{ row: 0, newCategory, certain: true, ...extra }]),
			rows,
			[],
		).get(0);
	expect(pick("Musikunterricht")).toBe("Musikunterricht");
	expect(pick("Musikunterricht", { kind: "income" })).toBeUndefined();
	for (const value of [
		"Bäcker",
		"Bäcker GmbH",
		"Einkauf",
		"Konto 42",
		"A@test.de",
		"Sonstiges",
		"A".repeat(49),
		"Test\nText",
		"<script>",
	])
		expect(pick(value)).toBeUndefined();
});
it("keeps unfamiliar business names and removes contact and reference details", () => {
	const { prompt } = classificationRequest(
		[
			{
				merchantName: "Wolkenfabrik GmbH*123",
				counterpartyName: "Max Mustermann",
				amountMinor: -10,
				description: "Max Mustermann EREF:ABCDEF Hosting/1234",
			},
		],
		Array.from({ length: 125 }, () => choices[0]),
	);
	expect(prompt).toContain("Wolkenfabrik");
	expect(prompt).toContain("Hosting");
	expect(prompt).not.toMatch(/Mustermann|ABCDEF|1234/);
	expect(JSON.parse(prompt).categories).toHaveLength(125);
});
it("allows purpose nouns from booking text while refusing personal names", () => {
	const sample = [
		{
			merchantName: "Klangwerk GmbH",
			description: "Beitrag Musikunterricht",
			amountMinor: -100,
		},
		{ merchantName: null, description: "Abschlag Strom", amountMinor: -500 },
		{ merchantName: null, description: "Max Muster", amountMinor: -90 },
	];
	expect([
		...classificationPicks(
			JSON.stringify(
				["Musikunterricht", "Strom", "Max Muster"].map((newCategory, row) => ({
					row,
					newCategory,
					certain: true,
				})),
			),
			sample,
			[],
		),
	]).toEqual([
		[0, "Musikunterricht"],
		[1, "Strom"],
	]);
});

it("retains commercial clues across 29 synthetic bookings in two batches", () => {
	const samples = Array.from({ length: 29 }, (_, i) => {
		const description =
			i < 11
				? `Karte ${["ALDI SÜD", "REWE CITY", "DB FERNVERKEHR", "O2 MOBIL", "1&1", "SHELL", "DM DROGERIE", "BURGER KING", "MEDIA MARKT", "EDEKA"][i % 10]}`
				: i < 19
					? ""
					: "Abschlag Strom";
		return {
			merchantName:
				i < 11 ? "PAYPAL" : i < 19 ? "REWE CITY" : "STADTWERKE WEST",
			description,
			bookingDate: "2026-10-12",
			amountMinor: -100 - i,
			currency: "EUR",
			bankDetails: {
				bankText: i < 21 ? "PMNT" : undefined,
				purpose: i < 19 ? description : undefined,
				reference: "secret-reference",
				note: "private-note",
			},
		};
	});
	for (const batch of [samples.slice(0, 20), samples.slice(20)]) {
		const { prompt } = classificationRequest(batch, []);
		expect(prompt).not.toMatch(/PMNT|reference|private|purpose/);
		const bookings = JSON.parse(prompt).bookings;
		for (const [i, sample] of batch.entries())
			expect(bookings[i]).toMatchObject({
				merchant: sample.merchantName,
				description: sample.description,
				bookingDate: sample.bookingDate,
				currency: "EUR",
				amountMinor: sample.amountMinor,
			});
		if (batch.length === 20)
			expect(
				new Set(bookings.slice(0, 11).map((b: { group: number }) => b.group))
					.size,
			).toBe(1);
		const reply = batch.map((_, row) => ({
			row,
			newCategory: row === 2 ? "Öffentlicher Verkehr" : "Einzelhandel",
		}));
		expect(classificationPicks(JSON.stringify(reply), batch, []).size).toBe(
			batch.length,
		);
	}
});
it("keeps label checks local and reports distinct outcomes", () => {
	const sample = [
		"Strom GmbH",
		"Strom",
		"Bahn",
		"Shop",
		"Shop",
		"Shop",
		null,
	].map((merchantName) => ({
		merchantName,
		description: merchantName ? "Abschlag Strom" : "Karte",
		amountMinor: -100,
	}));
	const reasons = new Map<number, FilingReason>();
	const picks = classificationPicks(
		JSON.stringify([
			{ row: 0, newCategory: "Strom" },
			{ row: 1, newCategory: "Stromversorgung" },
			{ row: 2, newCategory: "ÖPNV" },
			{ row: 3, skip: true },
			{ row: 4, newCategory: "Sonstiges" },
			{ row: 5, category: 1 },
			{ row: 6, category: 0 },
		]),
		sample,
		choices,
		reasons,
	);
	expect([...picks.values()]).toEqual(["Strom", "Stromversorgung", "ÖPNV"]);
	expect([...reasons.values()]).toEqual([
		"filed",
		"filed",
		"filed",
		"abstained",
		"invalid_label",
		"invalid_choice",
		"no_evidence",
	]);
});
it("limits bank context and changes strategy on each retry", () => {
	const { prompt } = classificationRequest(
		[0, 1, 2].map((attempts) => ({
			attempts,
			merchantName: "MAX MUSTERMANN",
			counterpartyName: "O2 TELEFONICA",
			description:
				"Max Mustermann token=PrivateKey EREF:ABC123 IBAN DE89 3704 0044 0532 0130 00 COBADEFFXXX",
			amountMinor: -150,
			bankDetails: {
				purpose: "Mobilfunk",
				ultimateCounterparty: "1&1",
				merchantCategoryCode: "4814",
				bankText: "Lastschrift",
				reference: "privat",
				note: "privat",
			},
		})),
		[],
	);
	expect(prompt).not.toMatch(
		/mustermann|private|ABC123|DE89|3704|COBA|privat/i,
	);
	const bookings = JSON.parse(prompt).bookings;
	expect(bookings[0]).toMatchObject({
		merchant: "O2 TELEFONICA / 1&1",
		purpose: "Mobilfunk",
		mcc: "4814",
		bankText: "Lastschrift",
	});
	expect(bookings.map((b: { strategy: string }) => b.strategy)).toEqual([
		"Zweck",
		"Muster",
		"Branche",
	]);
});
it("keeps card merchants without treating a card rail as purchase evidence", () => {
	const sample = [
		"ZAHLUNG MIT KARTE",
		"TANKSTELLE PINGUIN",
		"Tanken",
		"PINSEL & FARBE",
		"BlueSky Works",
	].map((merchantName) => ({
		merchantName,
		counterpartyName: merchantName,
		description: "",
		amountMinor: -12,
		bankDetails: null,
	}));
	const { bookings } = JSON.parse(classificationRequest(sample, []).prompt);
	expect(bookings.map((b: { merchant: string }) => b.merchant)).toEqual(
		sample.map((b) => b.merchantName),
	);
	expect(
		classificationPicks('[{"row":0,"category":0}]', sample, choices).size,
	).toBe(0);
});
