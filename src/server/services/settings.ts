import { ORPCError } from "@orpc/server";
import { eq, lte } from "drizzle-orm";
import { todayIso } from "@/domain/dates";
import { FxTable } from "@/domain/fx";
import { HIDEABLE_NAV_ITEMS } from "@/lib/navigation";
import { db } from "@/server/db";
import { fxRates, userSettings } from "@/server/db/schema";
import { exchangeHistory } from "./ecb";

export type Settings = {
	baseCurrency: string;
	locale: string;
	analysisMonths: number;
	hiddenNavItems: string[];
};

export async function getSettings(userId: string): Promise<Settings> {
	const row = await db.query.userSettings.findFirst({
		where: eq(userSettings.userId, userId),
	});
	if (!row) {
		await db.insert(userSettings).values({ userId }).onConflictDoNothing();
		return {
			baseCurrency: "EUR",
			locale: "de-DE",
			analysisMonths: 12,
			hiddenNavItems: [],
		};
	}
	return {
		baseCurrency: row.baseCurrency,
		locale: row.locale,
		analysisMonths: row.analysisMonths,
		hiddenNavItems: row.hiddenNavItems,
	};
}

export async function updateSettings(
	userId: string,
	patch: Partial<Settings>,
): Promise<Settings> {
	if (patch.hiddenNavItems) {
		const allowed = new Set(HIDEABLE_NAV_ITEMS.map((item) => item.href));
		if (patch.hiddenNavItems.some((href) => !allowed.has(href)))
			throw new ORPCError("BAD_REQUEST", { message: "Ungültiger Menüeintrag" });
		patch = { ...patch, hiddenNavItems: [...new Set(patch.hiddenNavItems)] };
	}
	await db
		.insert(userSettings)
		.values({ userId, ...patch })
		.onConflictDoUpdate({
			target: userSettings.userId,
			set: { ...patch, updatedAt: new Date() },
		});
	return getSettings(userId);
}

export async function loadFxTable(): Promise<FxTable> {
	const [saved, history] = await Promise.all([
		db.select().from(fxRates).where(lte(fxRates.date, todayIso())),
		exchangeHistory(),
	]);
	return new FxTable(saved, history.days);
}
export async function fxStatus() {
	const { days, failed } = await exchangeHistory();
	return { date: days.at(-1)?.date ?? null, failed };
}

export async function upsertFxRate(input: {
	date: string;
	base: string;
	quote: string;
	rate: number;
	source?: string;
}): Promise<void> {
	await db
		.insert(fxRates)
		.values({ ...input, source: input.source ?? "manual" })
		.onConflictDoUpdate({
			target: [fxRates.base, fxRates.quote, fxRates.date],
			set: { rate: input.rate, source: input.source ?? "manual" },
		});
}
