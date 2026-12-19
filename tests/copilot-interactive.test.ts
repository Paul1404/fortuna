import * as v from "valibot";
import { afterEach, expect, it, vi } from "vitest";
import { copilotHistory } from "@/lib/copilot-history";
import { CopilotAskInput } from "@/lib/schemas";
import {
	COPILOT_TOOLS,
	selectCopilotToolNames,
} from "@/server/services/copilot";
import * as broker from "@/server/services/investment-sources";
import * as bank from "@/server/services/transactions";

afterEach(() => {
	vi.restoreAllMocks();
});

it("selects transaction context for German turnover questions", () => {
	for (const question of [
		"Zeig meine Umsätze",
		"Welcher Umsatz war das?",
		"Alle Umsaetze",
	])
		expect(selectCopilotToolNames(question)).toContain("get_transactions");
});

it("keeps a follow-up valid after a long reply and an empty stream", () => {
	const messages = [
		{ role: "assistant" as const, content: `${"A".repeat(5000)}Buchung 101` },
		{ role: "assistant" as const, content: "" },
	];
	const history = copilotHistory(messages);
	const input = v.parse(CopilotAskInput, { question: "Weiter", history });
	expect(input.history).toHaveLength(1);
	expect(input.history[0].content).toMatch(/Buchung 101$/);
	expect(messages[0].content.length).toBeGreaterThan(4000);
});

it("reads past a full day of 100 bookings with separate broker totals", async () => {
	const read = vi
		.spyOn(bank, "listTransactions")
		.mockResolvedValue({ rows: [], total: 101, sumMinor: 0 });

	const investments = vi
		.spyOn(broker, "listInvestmentSourceTransactionPage")
		.mockResolvedValue({ rows: [], total: 4 });
	const tool = COPILOT_TOOLS.find((t) => t.name === "get_transactions");
	const input = {
		from: "2026-01-01",
		to: "2026-01-01",
		offset: 100,
		limit: 100,
	};
	const page = await tool?.execute("owner", input);
	expect(read).toHaveBeenCalledWith("owner", { ...input, sort: "date_desc" });
	expect(investments).toHaveBeenCalledWith("owner", input);
	expect(page).toMatchObject({ bankTotal: 101, investmentTotal: 4 });
	await expect(async () =>
		tool?.execute("owner", { limit: 101 }),
	).rejects.toThrow();
});
