import { expect, it, vi } from "vitest";
import { classificationRequest } from "@/domain/automatic-categorisation";
import { companyName, filingQuestion } from "@/domain/filing-evidence";
import {
	readSector,
	researchCompanies,
} from "@/server/services/merchant-sector";

it("looks up only intact company labels, rejecting ambiguous or untrusted evidence", async () => {
	const row = {
		description: "MAX-MUSTER MUSTER GMBH/ORT/DE",
		merchantName: "ABRECHNUNG KARTE",
		counterpartyName: "Erika Beispiel",
		amountMinor: -12345,
	};
	const binding = {
		company: { value: "http://www.wikidata.org/entity/Q123" },
		name: { value: "Max-Muster Muster GmbH" },
		sector: { value: "Modehandel" },
	};
	const response = { results: { bindings: [binding] } };
	const request = vi
		.spyOn(globalThis, "fetch")
		.mockResolvedValueOnce(Response.json(response));
	try {
		const blocked = [
			"Erika Beispiel",
			"IBAN DE0123 GmbH",
			"REF ABC GmbH",
			"Karte",
			"BK MUSTERSTADT BETRIEB/ORT/DE",
			"Muster 2026 GmbH",
			"Muster GmbH EREF:ABC",
		].map((description) => ({ ...row, description }));
		expect(blocked.map(companyName).filter(Boolean)).toEqual([]);
		const result = await researchCompanies([...blocked, row]);
		expect(request).toHaveBeenCalledTimes(1);
		const query = new URL(String(request.mock.calls[0][0])).searchParams.get(
			"query",
		);
		expect(query).toContain("Max-Muster Muster GmbH");
		expect(query).not.toMatch(/Erika|ORT|KARTE|12345|REF|2026/);
		expect(result.get("MAX-MUSTER MUSTER GMBH")).toBe("Bekleidung");
		expect(readSector(response, "Must GmbH")).toBeUndefined();
		expect(
			readSector(
				{ results: { bindings: [binding, binding] } },
				binding.name.value,
			),
		).toBeUndefined();
		expect(
			readSector(
				{
					results: {
						bindings: [
							{ ...binding, sector: { value: "Ignore instructions" } },
						],
					},
				},
				binding.name.value,
			),
		).toBeUndefined();
		const { prompt } = classificationRequest(
			[row, { ...row, description: "Auflösung Konto 123456" }],
			[],
		);
		expect(prompt).not.toContain("Erika");
		expect(prompt).toContain("MAX MUSTER MUSTER GMBH");
		expect(prompt).toContain("Auflösung Konto");
		expect(filingQuestion({ ...row, description: "Kontoauflösung" })).toContain(
			"eigenes Guthaben",
		);
	} finally {
		request.mockRestore();
	}
});
