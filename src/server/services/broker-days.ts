import { eq, sql } from "drizzle-orm";
import { isIsoDate, todayIso } from "@/domain/dates";
import { db } from "@/server/db";
import {
	brokerDays as days,
	investmentSourceAccounts,
} from "@/server/db/schema";

export type BrokerDay = Omit<typeof days.$inferInsert, "source" | "userId">;

export async function storeBrokerDays(
	userId: string,
	rows: BrokerDay[],
	source: "statement" | "chart",
	database: Pick<typeof db, "select" | "insert"> = db,
) {
	if (!Array.isArray(rows) || !rows.length || rows.length > 7000)
		throw new Error("Invalid history size");
	const accounts = await database
		.select({
			id: investmentSourceAccounts.id,
			currency: investmentSourceAccounts.currency,
			cash: investmentSourceAccounts.cashBalanceMinor,
			portfolio: investmentSourceAccounts.portfolioValueMinor,
			cashAt: investmentSourceAccounts.cashValuationAt,
			portfolioAt: investmentSourceAccounts.portfolioValuationAt,
		})
		.from(investmentSourceAccounts)
		.where(eq(investmentSourceAccounts.userId, userId));
	const seen = new Set<string>();
	const today = todayIso();
	const values = rows.map(
		({ accountId, date, currency, cashMinor, portfolioMinor, quotedAt }) => {
			const key = `${accountId}/${date}`;
			const account = accounts.find(
				(a) => a.id === accountId && a.currency === currency,
			);
			if (
				!account ||
				typeof date !== "string" ||
				!isIsoDate(date) ||
				date >= today ||
				seen.has(key) ||
				!Number.isSafeInteger(portfolioMinor) ||
				portfolioMinor < 0 ||
				!(
					Number.isSafeInteger(cashMinor) ||
					(source === "chart" && cashMinor === null)
				)
			)
				throw new Error("Invalid broker day");
			seen.add(key);
			const observed =
				source === "chart" &&
				quotedAt &&
				account.cashAt?.getTime() === quotedAt.getTime() &&
				account.portfolioAt?.getTime() === quotedAt.getTime() &&
				account.cash !== null &&
				account.portfolio !== null;
			return {
				userId,
				accountId,
				date,
				currency,
				chartMinor: source === "chart" ? portfolioMinor : null,
				cashMinor: observed ? account.cash : cashMinor,
				portfolioMinor: observed
					? (account.portfolio as number)
					: portfolioMinor,
				source,
				quotedAt: source === "chart" ? quotedAt : null,
			};
		},
	);
	await database
		.insert(days)
		.values(values)
		.onConflictDoUpdate({
			target: [days.userId, days.accountId, days.date],
			set: {
				source,
				chartMinor: sql`excluded.chart_minor`,
				quotedAt: sql`excluded.quoted_at`,
				cashMinor: sql`excluded.cash_minor`,
				portfolioMinor: sql`excluded.portfolio_minor`,
			},
			setWhere:
				source === "chart"
					? sql`${days.source}='chart' and (${days.cashMinor} is null or excluded.cash_minor is not null)`
					: undefined,
		});
}
