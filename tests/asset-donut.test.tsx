import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { Donut } from "@/components/charts/donut";

it("labels the visible slices as shares of the asset chart, even when the portfolio also contains cash", () => {
	const slices = [
		{ key: "vehicle", label: "Fahrzeuge", amountMinor: 75000, share: 0.15 },
		{ key: "other", label: "Sonstige", amountMinor: 25000, share: 0.05 },
	];
	const html = renderToStaticMarkup(
		<Donut slices={slices} totalMinor={100000} />,
	);
	expect(html).toContain("Fahrzeuge 75,0%");
	expect(html).toContain("Sonstige 25,0%");
	expect(html).not.toContain("15,0%");
});
