import { cardIssuer, evidenceType, genericCard } from "./filing-evidence";
import { normalizeIban } from "./transfers";

type Row = Parameters<typeof evidenceType>[0] & {
	currency: string;
	counterpartyIban: string | null;
	categorySource: string | null;
};
type Category = { id: string; name: string; kind: string };

function words(text: string) {
	return (
		text
			.normalize("NFKC")
			.toLowerCase()
			.replaceAll("ß", "ss")
			.match(/[\p{L}\p{N}]+/gu) ?? []
	);
}

// Payment methods and bank boilerplate alone do not describe a purchase.
const generic = new Set(
	`abbuchung abbuchungen abrechnung abrechnungen allgemein american angabe apple
auftrag ausgaben auszahlung bank bankeinzug banküberweisung beitrag belastung
bestellung buchung buchungstext credit dauerauftrag debit debitkarte
debitkartenzahlung diverses echtzeit echtzeitüberweisung einkauf einnahmen
einzahlung einzug entgelt entgelte erstattung express girocard giropay google
gutschrift karte kartenabrechnung karteneinsatz kartenzahlung kartenzahlungen
kategorie keine klarna konto kreditkarte kreditkartenzahlung lastschrift
lastschriften maestro mastercard ohne online pay payment paypal privat
rechnung referenz rückerstattung rückzahlung rücküberweisung sammelüberweisung
sepa sonstige sonstiges steuernummer test transfer umbuchung unbekannt
verwendungszweck visa zahlung zahlungen zahlungsausgang zahlungseingang
zahlungsverkehr übertrag überweisung überweisungsgutschrift`.split(/\s+/),
);

function specific(tokens: string[]) {
	return (
		tokens.join("").length >= 8 &&
		tokens.some((t) => t.length >= 4 && !generic.has(t)) &&
		tokens.every((t) => /^\p{L}+$/u.test(t))
	);
}

function texts(row: Row) {
	return [row.bankDetails?.purpose, row.description]
		.filter((s): s is string => typeof s === "string" && !!s)
		.map(words);
}

// Match complete words, allowing a German compound to be split on either side.
function mentions(tokens: string[], key: string) {
	for (let i = 0; i < tokens.length; i++) {
		let part = "";
		for (let j = i; j < tokens.length && part.length < key.length; j++) {
			part += tokens[j];
			if (part === key) return true;
			if (!key.startsWith(part)) break;
		}
	}
	return false;
}

function party(row: Row) {
	return words(row.counterpartyName || row.merchantName || "").join(" ");
}

function purposeKey(row: Row) {
	// A shared booking description must not override distinct bank purposes.
	const [purpose] = texts(row);
	if (!purpose) return;

	const meaningful = purpose.filter(
		(t) =>
			!/^\d+$/.test(t) &&
			![
				"sepa",
				"überweisung",
				"lastschrift",
				"gutschrift",
				"dauerauftrag",
			].includes(t),
	);
	const key = meaningful.join("");
	if (
		!specific(meaningful) ||
		generic.has(key) ||
		genericCard(meaningful.join(" ")) ||
		key === party(row).replaceAll(" ", "") ||
		(key === words(row.merchantName ?? "").join("") && !row.counterpartyName)
	)
		return;
	return key;
}

// Build once per review. Dates establish no precedence: a correction can
// explain an older booking, but conflicting examples require a decision.
export function purposeMatcher(
	categories: Category[],
	prior: (Row & { categoryId: string | null })[],
) {
	const labels = categories.flatMap((c) => {
		const tokens = words(c.name);
		return specific(tokens) &&
			!generic.has(tokens.join("")) &&
			!genericCard(c.name)
			? [{ ...c, key: tokens.join("") }]
			: [];
	});
	const history = new Map<string, typeof prior>();
	for (const p of prior) {
		if (
			p.categorySource !== "manual" ||
			!p.categoryId ||
			evidenceType(p) !== "ordinary" ||
			cardIssuer(p)
		)
			continue;
		const key = purposeKey(p);
		if (key) {
			const list = history.get(key) ?? [];
			list.push(p);
			history.set(key, list);
		}
	}
	return (row: Row) => {
		if (
			!row.amountMinor ||
			row.categorySource === "manual" ||
			evidenceType(row) !== "ordinary" ||
			cardIssuer(row)
		)
			return;
		const kind = row.amountMinor < 0 ? "expense" : "income";
		const fields = texts(row);
		if (
			fields.some((tokens) =>
				tokens.some((token) =>
					/^(?:nicht|kein(?:e|en|er|em|es)?|ignoriere|ignore|prompt|anweisung|kategorisiere|kategorie|statt|umbuchung|eigenübertrag|transfer)$/.test(
						token,
					),
				),
			)
		)
			return;
		const candidates = new Set<string>();
		for (const label of labels) {
			if (
				label.kind === kind &&
				fields.some((tokens) => mentions(tokens, label.key))
			)
				candidates.add(label.id);
		}
		let learned = false;
		const key = purposeKey(row);
		if (key) {
			for (const p of history.get(key) ?? []) {
				if (
					p.currency !== row.currency ||
					Math.sign(p.amountMinor) !== Math.sign(row.amountMinor) ||
					!p.categoryId
				)
					continue;
				const sameIban =
					row.counterpartyIban &&
					p.counterpartyIban &&
					normalizeIban(row.counterpartyIban) ===
						normalizeIban(p.counterpartyIban);
				if (row.counterpartyIban && p.counterpartyIban && !sameIban) continue;
				if (
					!sameIban &&
					(!party(row) || party(row) !== party(p) || genericCard(party(row)))
				)
					continue;
				learned = true;
				candidates.add(p.categoryId);
			}
		}
		if (!candidates.size) return;
		const [id] = candidates;
		if (
			candidates.size !== 1 ||
			!categories.some((c) => c.id === id && c.kind === kind)
		)
			return "conflict";
		return { id, learned };
	};
}
