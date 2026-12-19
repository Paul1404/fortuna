import { useCallback, useState } from "react";

/** Width of a container in CSS pixels; charts render in pixel space so text stays crisp. */
export function useMeasure<T extends HTMLElement>(
	fallback = 600,
): [React.RefCallback<T>, number] {
	const [width, setWidth] = useState(fallback);
	// An empty chart has no container. Observe it when the first data arrives.
	const ref = useCallback((el: T | null) => {
		if (!el) return;
		const update = () =>
			setWidth(Math.max(120, Math.floor(el.getBoundingClientRect().width)));
		update();
		const observer = new ResizeObserver(update);
		observer.observe(el);
		return () => observer.disconnect();
	}, []);
	return [ref, width];
}

export function niceTicks(min: number, max: number, count = 4): number[] {
	if (max === min) return [min];
	const span = max - min;
	const rough = span / count;
	const mag = 10 ** Math.floor(Math.log10(rough));
	const norm = rough / mag;
	const step = (norm < 1.5 ? 1 : norm < 3 ? 2 : norm < 7 ? 5 : 10) * mag;
	const start = Math.ceil(min / step) * step;
	const ticks: number[] = [];
	for (let v = start; v <= max + step * 0.001; v += step) {
		const tick = Math.round(v * 1e6) / 1e6;
		ticks.push(tick === 0 ? 0 : tick);
	}
	return ticks.filter((tick) => tick >= min && tick <= max);
}

/**
 * Keep the final date visible without squeezing it against its neighbour.
 * Labels are centred on their anchor, so the spacing has to exceed the label
 * itself: a German month label such as "Sept. 2026" measures about 72px, which
 * a 70px spacing let collide into a single run at phone width.
 */
export function visibleAxisLabelIndices(
	length: number,
	pointSpacing: number,
	minGap = 88,
): number[] {
	if (length <= 0) return [];
	if (length === 1) return [0];
	if (pointSpacing <= 0) return [length - 1];
	const every = Math.max(1, Math.ceil(minGap / pointSpacing));
	const indices: number[] = [];
	for (let index = 0; index < length - 1; index += every) {
		if ((length - 1 - index) * pointSpacing >= minGap) indices.push(index);
	}
	indices.push(length - 1);
	return indices;
}

export function moneyAxis(ticks: number[], currency: string, locale: string) {
	const compact = ticks.some((tick) => Math.abs(tick) >= 100_000_000);
	const formatter = new Intl.NumberFormat(locale, {
		style: "currency",
		currency,
		notation: compact ? "compact" : "standard",
		minimumFractionDigits: 0,
		maximumFractionDigits: 2,
	});
	const labels = ticks.map((tick) =>
		formatter.format(tick / 100).replace("-", "−"),
	);
	// Leave room for local separators and currency codes at the 10 px axis font.
	const left = Math.max(52, ...labels.map((label) => label.length * 7 + 8));
	return { labels, left };
}
