import { sql } from "drizzle-orm";
import { addDays, isIsoDate, todayIso } from "@/domain/dates";
import type { EcbDay } from "@/domain/fx";
import { db } from "@/server/db";
import { ecbDays } from "@/server/db/schema";

export function parseEcb(xml: string, today: string): EcbDay[] {
	const invalid = new Error("Invalid ECB publication");
	if (!xml.trimEnd().endsWith("</gesmes:Envelope>")) throw invalid;
	const days: EcbDay[] = [];
	for (const [, date, body] of xml.matchAll(
		/<Cube\s+time=['"](.*?)['"]\s*>([\s\S]*?)<\/Cube>/g,
	)) {
		if (
			!isIsoDate(date) ||
			date > today ||
			(days.length && date >= days[days.length - 1].date)
		)
			throw invalid;
		const rates: Record<string, number> = {};
		const remainder = body.replace(
			/<Cube\s+currency=['"]([A-Z]{3})['"]\s+rate=['"](\d+(?:\.\d+)?)['"]\s*\/>/g,
			(_, code: string, value: string) => {
				const rate = Number(value);
				if (
					code === "EUR" ||
					rates[code] ||
					!Number.isFinite(rate) ||
					rate <= 0
				)
					throw invalid;
				rates[code] = rate;
				return "";
			},
		);
		if (remainder.trim() || !rates.USD || !rates.GBP || !rates.CHF)
			throw invalid;
		days.push({ date, rates });
	}
	if (!days.length || days.length !== xml.match(/<Cube\s+time=/g)?.length)
		throw invalid;
	return days.reverse();
}

async function download(full: boolean, today: string) {
	const feed = full ? "hist" : "hist-90d";
	const response = await fetch(
		`https://www.ecb.europa.eu/stats/eurofxref/eurofxref-${feed}.xml`,
		{ signal: AbortSignal.timeout(6000), redirect: "error" },
	);
	if (!response.ok || !response.body) throw new Error("ECB unavailable");
	let size = 0;
	const bounded = response.body.pipeThrough(
		new TransformStream<Uint8Array, Uint8Array>({
			transform(chunk, controller) {
				size += chunk.length;
				if (size > 16 * 1024 * 1024) throw new Error("ECB feed too large");
				controller.enqueue(chunk);
			},
		}),
	);
	const days = parseEcb(await new Response(bounded).text(), today);
	if (full && days[0].date !== "1999-01-04")
		throw new Error("Incomplete ECB history");
	return days;
}

type History = { days: EcbDay[]; failed: boolean };
let cached: History | undefined;
let retryAt = 0;
let pending: Promise<History> | undefined;

async function refresh(): Promise<History> {
	const days =
		cached?.days ?? (await db.select().from(ecbDays).orderBy(ecbDays.date));
	const today = todayIso();
	const last = days.at(-1)?.date;
	try {
		if (last !== today && !process.env.FORTUNA_INTEGRATION_TEST) {
			const updates = await download(
				!last || last < addDays(today, -75),
				today,
			);
			if (last && updates[updates.length - 1].date < last)
				throw new Error("ECB feed regressed");
			const changed = updates.filter((day) => !last || day.date >= last);
			await db
				.insert(ecbDays)
				.values(changed)
				.onConflictDoUpdate({
					target: ecbDays.date,
					set: { rates: sql`excluded.rates` },
					setWhere: sql`ecb_days.rates IS DISTINCT FROM excluded.rates`,
				});
			return {
				days: [...days.filter((day) => day.date < changed[0].date), ...changed],
				failed: false,
			};
		}
		return { days, failed: false };
	} catch {
		return { days, failed: true };
	}
}

export async function exchangeHistory() {
	if (cached && Date.now() < retryAt) return cached;
	pending ??= refresh()
		.then((history) => {
			cached = history;
			retryAt = Date.now() + (history.failed ? 10 : 60) * 60_000;
			return history;
		})
		.finally(() => {
			pending = undefined;
		});
	return pending;
}
