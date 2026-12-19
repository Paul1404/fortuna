import { expect, it } from "vitest";
import { transferDecision } from "@/domain/transfer-evidence";

const row = {
	accountId: "a",
	currency: "EUR",
	amountMinor: -1234,
	description: "Depot Sparrate",
	merchantName: null,
	counterpartyName: null,
	counterpartyIban: "DE00 0000 0000 0000 0000 00",
	bookingDate: "2026-10-07",
};
const priors = ["2025-01-03", "2026-07-07", "2026-08-06", "2026-09-08"].map(
	(bookingDate) => ({ ...row, bookingDate, categoryId: "t" }),
);
const labels = [{ id: "t", name: "Geldanlage", kind: "transfer" }];
it("requires a matching purpose on the same account and unanimous manual decisions", () => {
	expect(transferDecision(row, "", [], priors, labels)).toEqual({ id: "t" });
	for (const changes of [
		{ accountId: "b" },
		{ description: "Anderer Zweck" },
		{ currency: "USD" },
		{ counterpartyName: "Andere Person" },
	])
		expect(
			transferDecision({ ...row, ...changes }, "", [], priors, labels),
		).toBe("review");
	expect(
		transferDecision(
			row,
			"",
			[],
			[...priors, { ...priors[0], categoryId: "expense" }],
			labels,
		),
	).toBe("review");
	expect(transferDecision(row, "", [], priors.slice(0, 1), labels)).toBe(
		"review",
	);
});
it("requires a recent monthly run from the same issuer, independent of older gaps", () => {
	const cards = [{ ...labels[0], name: "Kreditkartenabrechnung" }];
	const history = priors.map((p) => ({
		...p,
		merchantName: "American Express Europe",
	}));
	const target = { ...row, merchantName: "Amex" };
	expect(transferDecision(target, "", [], history, cards)).toEqual({ id: "t" });
	expect(
		transferDecision(
			{ ...row, merchantName: "Barclays" },
			"",
			[],
			history,
			cards,
		),
	).toBe("review");
	expect(transferDecision(target, "", [], history.slice(0, 3), cards)).toBe(
		"review",
	);
	expect(
		transferDecision(
			{ ...target, bookingDate: "2026-10-24" },
			"",
			[],
			history,
			cards,
		),
	).toBe("review");
});
it("needs both the owner and another own IBAN even with an opposite amount", () => {
	const credit = {
		...row,
		amountMinor: 1234,
		description: "Kontoauflösung Muster Alex",
	};
	const accounts = [{ id: "b", iban: row.counterpartyIban, currency: "EUR" }];
	expect(transferDecision(credit, "Alex", accounts, priors, labels)).toBe(
		"own",
	);
	for (const changes of [
		{ id: row.accountId },
		{ currency: "USD" },
		{ name: "Gemeinschaftskonto" },
	])
		expect(
			transferDecision(
				credit,
				"Alex",
				[{ ...accounts[0], ...changes }],
				priors,
				labels,
			),
		).toBeUndefined();
	expect(
		transferDecision(
			credit,
			"Alex",
			[...accounts, ...accounts],
			priors,
			labels,
		),
	).toBeUndefined();
	expect(
		transferDecision(credit, "Alex Muster", accounts, priors, labels),
	).toBe("own");
	expect(
		transferDecision(credit, "Alex Test", accounts, priors, labels),
	).toBeUndefined();
	expect(
		transferDecision(credit, "Alex Muster", [], priors, labels),
	).toBeUndefined();
});
