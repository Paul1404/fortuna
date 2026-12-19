import { cardIssuer, evidenceType } from "./filing-evidence";
import { normalizeDescription, normalizeMerchantName } from "./normalize";
import { normalizeIban } from "./transfers";

type Row = {
	accountId: string;
	currency: string;
	amountMinor: number;
	description: string;
	merchantName: string | null;
	counterpartyName: string | null;
	counterpartyIban: string | null;
	bookingDate: string;
	bankDetails?: { purpose?: string } | null;
};
type Prior = Row & { categoryId: string | null };

function words(value: string): string[] {
	return value.toLowerCase().match(/\p{L}+/gu) ?? [];
}

function monthlyStatement(row: Row, prior: Prior[]) {
	const month = (date: string) =>
		Number(date.slice(0, 4)) * 12 + Number(date.slice(5, 7));
	const day = (date: string) => Number(date.slice(8));
	const issuer = cardIssuer(row);
	if (!issuer || prior.some((p) => cardIssuer(p) !== issuer)) return false;
	const target = month(row.bookingDate);
	if (prior.some((p) => month(p.bookingDate) === target)) return false;
	return [1, 2, 3].every((offset) => {
		const matches = prior.filter(
			(p) => month(p.bookingDate) === target - offset,
		);
		return (
			matches.length === 1 &&
			Math.abs(day(matches[0].bookingDate) - day(row.bookingDate)) <= 5
		);
	});
}

// A category excludes the amount from cashflow. It never asserts a second leg.
export function transferDecision(
	row: Row,
	owner: string,
	accounts: {
		name?: string;
		id: string;
		iban: string | null;
		currency: string;
	}[],
	history: Prior[],
	categories: { id: string; kind: string; name: string }[],
) {
	const iban = normalizeIban(row.counterpartyIban ?? "");
	if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(iban)) return;
	if (evidenceType(row) === "closure") {
		const name = words(owner);
		const text = words(row.counterpartyName || row.description);
		const matches = accounts.filter(
			(a) =>
				a.currency === row.currency && normalizeIban(a.iban ?? "") === iban,
		);
		if (
			row.amountMinor > 0 &&
			matches.length === 1 &&
			matches[0].id !== row.accountId &&
			name.length > 0 &&
			name.every((w) => text.includes(w)) &&
			!/gemeinschaft|joint|oder-konto|und-konto|fremdkonto|\bund\b|\bu\.\s|&/i.test(
				[
					matches[0].name,
					row.counterpartyName,
					row.description,
					row.bankDetails?.purpose,
				].join(" "),
			)
		)
			return "own";
		return;
	}
	const prior = history.filter(
		(p) =>
			normalizeIban(p.counterpartyIban ?? "") === iban &&
			Math.sign(p.amountMinor) === Math.sign(row.amountMinor),
	);
	const category = categories.find((c) => c.id === prior[0]?.categoryId);
	if (
		!prior.some((p) =>
			categories.some((c) => c.id === p.categoryId && c.kind === "transfer"),
		)
	)
		return;
	if (
		row.amountMinor >= 0 ||
		prior.length < 3 ||
		category?.kind !== "transfer" ||
		!prior.every(
			(p) => p.categoryId === category.id && p.currency === row.currency,
		)
	)
		return "review";
	if (
		/^Kreditkartenabrechnung$/i.test(category.name) &&
		monthlyStatement(row, prior)
	)
		return { id: category.id };
	const purpose = normalizeMerchantName(
		row.bankDetails?.purpose || row.description,
	);
	if (
		/^Geldanlage$/i.test(category.name) &&
		/\p{L}/u.test(normalizeDescription(purpose)) &&
		prior.some(
			(p) =>
				p.accountId === row.accountId &&
				normalizeMerchantName(p.bankDetails?.purpose || p.description) ===
					purpose &&
				normalizeMerchantName(p.counterpartyName ?? "") ===
					normalizeMerchantName(row.counterpartyName ?? ""),
		)
	)
		return { id: category.id };
	return "review";
}
