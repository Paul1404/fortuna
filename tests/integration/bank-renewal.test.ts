import { generateKeyPairSync, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { expect, it, vi } from "vitest";
import { db, pool } from "@/server/db";
import { user } from "@/server/db/auth-schema";
import { accounts, bankConnections, transactions } from "@/server/db/schema";
import { createAccount } from "@/server/services/accounts";
import { listConnections } from "@/server/services/connections";
import {
	completeEnableBankingConnection,
	failEnableBankingConnection,
	reconnectBank,
	wasRecentlyCompleted,
} from "@/server/services/enable-banking";
import { storeEnableBankingCredential } from "@/server/services/provider-credentials";
import { withBankConnectionLock } from "@/server/services/sync-coalescing";
import { insertTransactions } from "@/server/services/transactions";

it("renews only the latest consent on the original connection and keeps booking history", async () => {
	const userId = randomUUID();
	let state = "";
	let omitReference = false;
	const provider = vi.fn(async (url: string, init: RequestInit) => {
		const path = new URL(url).pathname;
		if (path === "/aspsps")
			return Response.json({ aspsps: [{ name: "Testbank", country: "LU" }] });
		if (path === "/auth") {
			const request = JSON.parse(String(init.body));
			expect(request.aspsp).toEqual({ name: "Testbank", country: "LU" });
			state = request.state;
			return Response.json({
				url: "https://bank.invalid/login",
				authorization_id: "test",
			});
		}
		if (path === "/sessions")
			return Response.json({ session_id: "new", accounts: ["new-uid"] });
		if (path.endsWith("/details"))
			return Response.json({
				account_id: omitReference ? {} : { iban: "LU123" },
				currency: "EUR",
			});
		if (path.endsWith("/balances")) return Response.json({ balances: [] });
		if (path.endsWith("/transactions"))
			return Response.json({ transactions: [] });
		throw new Error("unexpected request");
	});
	vi.stubGlobal("fetch", provider);
	try {
		await db
			.insert(user)
			.values({ id: userId, name: "Test", email: `${userId}@example.invalid` });
		await storeEnableBankingCredential(userId, {
			applicationId: randomUUID(),
			privateKeyPem: generateKeyPairSync("rsa", { modulusLength: 2048 })
				.privateKey.export({ format: "pem", type: "pkcs8" })
				.toString(),
		});
		const [{ id }] = await db
			.insert(bankConnections)
			.values({
				userId,
				provider: "enable-banking",
				institutionName: "Testbank",
				institutionCountry: "LU",
				status: "expired",
				consentExpiresAt: new Date(0),
				automaticRetryAt: new Date(Date.now() + 60000),
			})
			.returning();
		const account = await createAccount(userId, {
			name: "Test",
			type: "current",
			currency: "EUR",
			openingBalanceDate: "2025-01-01",
			openingBalanceMinor: 100,
		});
		await db
			.update(accounts)
			.set({
				providerAccountId: "old",
				providerAccountRef: "LU123",
				bankConnectionId: id,
			})
			.where(eq(accounts.id, account.id));
		await insertTransactions(
			userId,
			account.id,
			[{ bookingDate: "2025-01-02", description: "History", amountMinor: -10 }],
			{ importSource: "provider:enable-banking" },
		);
		await expect(reconnectBank(randomUUID(), id)).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		await expect(reconnectBank(userId, id)).rejects.toMatchObject({
			code: "TOO_MANY_REQUESTS",
		});
		await db
			.update(bankConnections)
			.set({ automaticRetryAt: null })
			.where(eq(bankConnections.id, id));
		await withBankConnectionLock(userId, id, async () => {
			await expect(reconnectBank(userId, id)).rejects.toMatchObject({
				code: "CONFLICT",
			});
		});
		expect(provider).not.toHaveBeenCalled();
		expect(await reconnectBank(userId, id)).toEqual({
			redirectUrl: "https://bank.invalid/login",
		});
		const cancelled = state;
		await failEnableBankingConnection(cancelled);
		expect(await listConnections(userId)).toMatchObject([
			{ id, canReconnect: true, canSync: false, accountCount: 1 },
		]);
		await expect(
			completeEnableBankingConnection(cancelled, "code"),
		).rejects.toThrow();
		await reconnectBank(userId, id);
		const stale = state;
		await reconnectBank(userId, id);
		await failEnableBankingConnection(stale);
		await expect(
			completeEnableBankingConnection(stale, "code"),
		).rejects.toThrow();
		await completeEnableBankingConnection(state, "code");
		expect(await wasRecentlyCompleted(state)).toBe(true);
		expect(await listConnections(userId)).toMatchObject([
			{ id, canReconnect: false, canSync: true, accountCount: 1 },
		]);
		await expect(reconnectBank(userId, id)).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});
		expect(
			await db.select().from(accounts).where(eq(accounts.userId, userId)),
		).toMatchObject([{ id: account.id, providerAccountId: "new-uid" }]);
		expect(
			await db
				.select()
				.from(transactions)
				.where(eq(transactions.accountId, account.id)),
		).toHaveLength(1);
		// Even a reused session UID cannot identify an account on its own.
		omitReference = true;
		await db
			.update(bankConnections)
			.set({ consentExpiresAt: new Date(0) })
			.where(eq(bankConnections.id, id));
		await reconnectBank(userId, id);
		await completeEnableBankingConnection(state, "code");
		expect(await listConnections(userId)).toMatchObject([
			{
				accountCount: 1,
				lastError: expect.stringContaining("nicht alle bisherigen Konten"),
			},
		]);
		expect(
			await db.select().from(accounts).where(eq(accounts.userId, userId)),
		).toMatchObject([{ id: account.id, providerAccountId: null }]);
	} finally {
		vi.unstubAllGlobals();
		await db.delete(user).where(eq(user.id, userId));
		await pool.end();
	}
});
