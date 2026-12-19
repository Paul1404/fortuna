import { afterEach, expect, it, vi } from "vitest";
import { FxTable } from "@/domain/fx";
import { exchangeHistory, parseEcb } from "@/server/services/ecb";

const friday = { date: "2026-12-18", rates: { USD: 1.2, CHF: 0.9, GBP: 0.8 } };
const monday = { date: "2026-12-21", rates: { USD: 1.4, CHF: 1, GBP: 0.9 } };
const xml = `<gesmes:Envelope><Cube><Cube time='2026-12-21'>
<Cube currency='USD' rate='1.4'/><Cube currency='CHF' rate='1'/><Cube currency='GBP' rate='0.9'/>
</Cube></Cube></gesmes:Envelope>`;
vi.mock("@/server/db", () => ({
	db: {
		select: () => ({ from: () => ({ orderBy: async () => [friday] }) }),
		insert: () => ({ values: () => ({ onConflictDoUpdate: vi.fn() }) }),
	},
}));
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

it("uses the last published day for both legs and keeps saved observations on ties", () => {
	const fx = new FxTable(
		[{ date: friday.date, base: "EUR", quote: "USD", rate: 1.1 }],
		[friday, monday],
	);
	expect(fx.rate("USD", "CHF", "2026-12-20")).toBeCloseTo(0.75);
	expect(fx.rate("USD", "EUR", friday.date)).toBeCloseTo(1 / 1.1);
	expect(fx.rate("EUR", "USD", monday.date)).toBe(1.4);
	expect(fx.rate("CHF", "GBP", "2026-12-17")).toBeNull();
	expect(fx.convert(1200, "USD", "GBP", friday.date)).toEqual({
		amountMinor: 800,
		missing: false,
	});
	expect(fx.convert(1200, "USD", "XYZ", friday.date).missing).toBe(true);
});

it("rejects malformed, incomplete or future publications", () => {
	expect(parseEcb(xml, monday.date)).toEqual([monday]);
	expect(() => parseEcb(xml, friday.date)).toThrow();
	for (const invalid of [
		xml.slice(0, -5),
		xml.replace("1.4", "0"),
		xml.replace("1.4", "NaN"),
		xml.replace("CHF", "USD"),
		xml.replace("12-21", "02-30"),
	]) {
		expect(() => parseEcb(invalid, monday.date)).toThrow();
	}
});

it("coalesces reads, retains stored days during an outage and retries without account data", async () => {
	vi.useFakeTimers().setSystemTime(new Date("2026-12-21T17:00:00Z"));
	const fetcher = vi
		.fn()
		.mockRejectedValueOnce(new Error())
		.mockResolvedValueOnce(new Response(xml));
	vi.stubGlobal("fetch", fetcher);
	const [a, b] = await Promise.all([exchangeHistory(), exchangeHistory()]);
	expect(a).toEqual({ days: [friday], failed: true });
	expect(b).toBe(a);
	await exchangeHistory();
	expect(fetcher).toHaveBeenCalledTimes(1);
	vi.advanceTimersByTime(600001);
	expect(await exchangeHistory()).toEqual({
		days: [friday, monday],
		failed: false,
	});
	expect(fetcher).toHaveBeenLastCalledWith(
		"https://www.ecb.europa.eu/stats/eurofxref/eurofxref-hist-90d.xml",
		{ signal: expect.any(AbortSignal), redirect: "error" },
	);
});
