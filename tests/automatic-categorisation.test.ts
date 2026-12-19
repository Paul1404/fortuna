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
