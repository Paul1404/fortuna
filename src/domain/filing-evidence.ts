import type { BankTransactionDetails } from "./bank-transaction-details";

type Evidence = {
	merchantName: string | null;
	counterpartyName?: string | null;
	description: string;
	amountMinor: number;
	bankDetails?: BankTransactionDetails | null;
};

export function genericCard(value?: string | null) {
	return (
		!!value &&
		value
			.trim()
			.split(/[ -]+/)
			.every((word) =>
				/^(?:abrechnung|zahlung|mit|per|karte|kartenzahlung|visa|mastercard|kreditkarte|debitkarte|girocard|ec|pos|lastschrift|sepa|card|payment|\d+)$/i.test(
					word,
				),
			)
	);
}

// Only a complete legal name may cross the public lookup boundary.
export function companyName(row: Evidence) {
	for (const value of [
		row.description,
		row.bankDetails?.purpose,
		row.counterpartyName,
		row.merchantName,
	]) {
		const name = value?.split("/", 1)[0].trim();
		if (
			name &&
			name.length <= 72 &&
			/^[A-Za-zÄÖÜäöüß]{2,}(?:[ -][A-Za-zÄÖÜäöüß]{2,}){0,6} (?:GmbH|OHG|AG|KG|SE|Ltd)$/i.test(
				name,
			) &&
			!/\b(?:iban|bic|konto|karte|zahlung|abrechnung|eref|mref|kref|cred|ref|referenz|mandat|rechnung|auftrag|kundennummer|sepa|von|an|für|tan|pin|token|password|passwort|secret|bearer|zweck|bestellung|vertrag|herr|frau)\b/i.test(
				name,
			)
		)
			return name;
	}
}

export function evidenceType(row: Evidence) {
	const text = [
		row.description,
		row.bankDetails?.purpose,
		row.bankDetails?.bankText,
	].join(" ");
	if (
		/konto\s*auf(lösung|loesung)|auf(lösung|loesung)\s+(?:des\s+)?kontos?/i.test(
			text,
		)
	)
		return "closure";
	if (
		/(?:master\s*card|visa|kreditkarte[n]?)\s*[- ]?(?:monats)?abrechnung|abrechnung\s+(?:der\s+)?(?:master\s*card|visa|kreditkarte)|kreditkarten?ausgleich/i.test(
			text,
		)
	)
		return "statement";
	if (
		genericCard(row.merchantName) ||
		(!row.merchantName && genericCard(row.description))
	)
		return "card";
	return "ordinary";
}

export function filingQuestion(row: Evidence) {
	switch (evidenceType(row)) {
		case "closure":
			return "Wurde bei der Kontoauflösung eigenes Guthaben umgebucht oder war es eine Zahlung von Dritten?";
		case "statement":
			return "Sind die einzelnen Kartenumsätze schon erfasst oder soll die Abrechnung als Ausgabe zählen?";
		case "card":
			return row.amountMinor > 0
				? "Zu welcher Kartenzahlung gehört die Gutschrift?"
				: companyName(row)
					? "Was haben Sie dort mit der Karte bezahlt?"
					: "Bei welchem Händler haben Sie mit der Karte bezahlt und wofür?";
		default:
			return row.amountMinor < 0
				? "Wofür haben Sie bezahlt? Wählen Sie die passende Kategorie."
				: "Wofür haben Sie das Geld erhalten? Wählen Sie die passende Kategorie.";
	}
}
