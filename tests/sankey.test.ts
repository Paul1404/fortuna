import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Sankey, wrapSankeyLabel } from "@/components/charts/sankey";

describe("Sankey labels", () => {
	it("wraps long holding names without losing words", () => {
		const label = "Rolex Oyster Perpetual 36 Diamond Dial Full Set";
		const lines = wrapSankeyLabel(label, 20);
		expect(lines.join(" ")).toBe(label);
		expect(lines.every((line) => line.length <= 20)).toBe(true);
	});

	it("breaks a single long word rather than clipping it", () => {
		const label = "A".repeat(45);
		const lines = wrapSankeyLabel(label, 20);
		expect(lines.join("")).toBe(label);
		expect(lines.every((line) => line.length <= 20)).toBe(true);
	});
});

it("keeps labels for small holdings and separates them from their neighbours", () => {
	const leaves = [1000000, 1, 1, 1].map((amountMinor, index) => ({
		key: String(index),
		label: "Position " + index,
		group: "cash",
		amountMinor,
	}));
	const html = renderToStaticMarkup(
		createElement(Sankey, {
			leaves,
			groups: [{ key: "cash", label: "Geld" }],
			netWorthMinor: 1000003,
			liabilitiesMinor: 0,
		}),
	);
	const rows = Array.from(
		html.matchAll(/<text [^>]*y="([0-9.]+)"[^>]*text-anchor="end"/g),
		(match) => Number(match[1]),
	);
	expect(rows).toHaveLength(leaves.length);
	for (let index = 1; index < rows.length; index++)
		expect(rows[index] - rows[index - 1]).toBeGreaterThanOrEqual(24);
});
