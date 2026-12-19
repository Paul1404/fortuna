import { expect, it } from "vitest";
import {
	classificationPicks,
	classificationRequest,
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
it("omits identifiers and amounts", () => {
	const { prompt } = classificationRequest(rows, choices);
	expect(prompt).not.toMatch(/@|example|DE89|3704|123/);
	expect(prompt).toContain("Bäcker");
});
it("requires a unique certain choice of the right direction", () => {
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
