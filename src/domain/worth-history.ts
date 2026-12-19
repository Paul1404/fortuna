export const coverageLabels = {
	actual: "Erfasster Stand",
	reconstructed: "Rekonstruiert",
	combined: "Rekonstruiert mit Depotgesamtwert",
	close: "Bestätigter Tagesstand",
	partial: "Teilwert ohne vollständiges Depot",
	gap: "Keine Vergleichsdaten",
};
export type Coverage = keyof typeof coverageLabels;

export function historyLines(
	points: {
		date: string;
		valueMinor: number;
		coverage: Coverage;
		breakBefore?: boolean;
	}[],
	label: string,
	area: boolean,
	color?: string,
) {
	const lines: {
		key: string;
		label: string;
		area: boolean;
		color?: string;
		dashed: boolean;
		points: { x: string; y: number; note: string }[];
	}[] = [];
	for (const point of points) {
		const partial = point.coverage === "partial";
		if (!lines.length || point.breakBefore || lines.at(-1)?.dashed !== partial)
			lines.push({
				key: point.date,
				label,
				area: area && !partial,
				color,
				dashed: partial,
				points: [],
			});
		lines[lines.length - 1].points.push({
			x: point.date,
			y: point.valueMinor,
			note: coverageLabels[point.coverage],
		});
	}
	return lines;
}
