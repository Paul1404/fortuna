import { expect, it } from "vitest";
import { historyLines } from "@/domain/worth-history";
import { parsePortfolioChart } from "@/server/providers/investment/scalable-cli";

it("keeps the reference close, rounds four decimals and uses Berlin dates around DST", () => {
	const chart = {
		account_id: "account",
		portfolio_id: "portfolio",
		result: {
			target: "portfolio",
			timeframe: "max",
			point_count: 2,
			closing_reference_point: {
				timestamp_utc: "2026-10-24T21:00:00Z",
				valuation: 1.005,
			},
			data_points: [
				{ timestamp_utc: "2026-10-25T22:00:00Z", valuation: 2.9949 },
				{ timestamp_utc: "2026-10-25T23:30:00Z", valuation: 500 },
			],
		},
	};
	expect(parsePortfolioChart(chart, "2026-10-26").days).toMatchObject([
		{ date: "2026-10-24", portfolioMinor: 101, cashMinor: null },
		{ date: "2026-10-25", portfolioMinor: 299, cashMinor: null },
	]);
	chart.result.data_points[1].timestamp_utc = "2026-10-25T22:30:00Z";
	expect(() => parsePortfolioChart(chart)).toThrow();
	chart.result.target = "instrument";
	expect(() => parsePortfolioChart(chart)).toThrow();
});
it("never joins partial totals or gaps to complete values", () => {
	const lines = historyLines(
		[
			{ date: "a", valueMinor: 1, coverage: "partial" },
			{ date: "b", valueMinor: 500, coverage: "combined" },
			{ date: "d", valueMinor: 505, coverage: "actual", breakBefore: true },
		],
		"Test",
		true,
	);
	expect(lines.map((l) => l.points.length)).toEqual([1, 1, 1]);
	expect(lines[0].dashed).toBe(true);
});
