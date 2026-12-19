import { generateKeyPairSync, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { addMonths, todayIso } from "@/domain/dates";
import { encryptSecret } from "@/server/crypto";
import { db, pool } from "@/server/db";
import { user } from "@/server/db/auth-schema";
import { bankConnections, externalConnections } from "@/server/db/schema";
import {
	syncConnection,
	syncDueConnections,
} from "@/server/services/connections";
import { completeEnableBankingConnection } from "@/server/services/enable-banking";
import {
	disconnectKataster,
	getKatasterSummary,
} from "@/server/services/kataster";
import { storeEnableBankingCredential } from "@/server/services/provider-credentials";
import {
	completeRemiseConnection,
	disconnectRemise,
	syncRemiseConnection,
} from "@/server/services/remise";
import {
	scalableHostedStatus,
	syncScalableHostedDue,
} from "@/server/services/scalable-hosted";
import { withScalableReadSessionLock } from "@/server/services/scalable-read-lock";

const userId = randomUUID();
beforeAll(async () => {
	await db
		.insert(user)
		.values({ id: userId, name: "Test", email: `${userId}@example.invalid` });
});
afterEach(async () => {
	vi.unstubAllGlobals();
	await db
		.delete(externalConnections)
		.where(eq(externalConnections.userId, userId));
});
afterAll(async () => {
	await db.delete(user).where(eq(user.id, userId));
	await pool.end();
});

it("reports an expired consent once across concurrent and later visits", async () => {
	const [row] = await db
		.insert(bankConnections)
		.values({
			userId,
			provider: "enable-banking",
			institutionName: "Test",
			encryptedSecret: encryptSecret("{}"),
			consentExpiresAt: new Date(0),
		})
		.returning();
	const visits = await Promise.all([
		syncDueConnections(userId),
		syncDueConnections(userId),
	]);
	expect(visits.reduce((n, r) => n + r.expired, 0)).toBe(1);
	const current = () =>
		db.query.bankConnections.findFirst({
			where: eq(bankConnections.id, row.id),
		});
	const expired = await current();
	expect(await syncDueConnections(userId)).toMatchObject({
		expired: 0,
		attempted: 0,
	});
	expect(await current()).toEqual(expired);
});

it.each(["active", "error"] as const)(
	"rechecks a queued Scalable read after another replica finishes with %s",
	async (status) => {
		const [row] = await db
			.insert(externalConnections)
			.values({
				userId,
				provider: "scalable_hosted_cli",
				status: "active",
				encryptedSecret: encryptSecret("{}"),
			})
			.returning();
		await withScalableReadSessionLock(userId, async () => {
			expect(await syncScalableHostedDue(userId)).toEqual({ attempted: true });
			await db
				.update(externalConnections)
				.set({
					status,
					lastAttemptedSyncAt: new Date(),
					lastSyncAt: status === "active" ? new Date() : null,
				})
				.where(eq(externalConnections.id, row.id));
		});
		await vi.waitFor(async () =>
			expect((await scalableHostedStatus(userId)).syncing).toBe(false),
		);
		const current = await db.query.externalConnections.findFirst({
			where: eq(externalConnections.id, row.id),
		});
		expect(current?.scalableReadGeneration).toBe(row.scalableReadGeneration);
	},
);

it.each(["callback", "refresh"])(
	"does not restore disconnected Remise credentials after a late %s",
	async (mode) => {
		const state = randomUUID();
		const callback = mode === "callback";
		const secret = callback
			? {
					kind: "pending",
					codeVerifier: "test",
					redirectUri: "https://example.invalid",
				}
			: { kind: "token", expiresAt: 0, refreshToken: "test" };
		await db.insert(externalConnections).values({
			userId,
			provider: "remise",
			status: callback ? "pending" : "active",
			providerConnectionId: state,
			clientId: "test",
			encryptedSecret: encryptSecret(JSON.stringify(secret)),
		});
		const fetch = vi.fn(async (url: string) => {
			if (!String(url).endsWith("/token"))
				throw new Error("unexpected request");
			await disconnectRemise(userId);
			return Response.json({ access_token: "test", refresh_token: "test" });
		});
		vi.stubGlobal("fetch", fetch);
		await expect(
			callback
				? completeRemiseConnection(state, "test")
				: syncRemiseConnection(userId),
		).rejects.toThrow();
		const row = await db.query.externalConnections.findFirst({
			where: eq(externalConnections.userId, userId),
		});
		expect(row?.status).toBe("disconnected");
		expect(row?.encryptedSecret === null).toBe(true);
		expect(fetch).toHaveBeenCalledTimes(1);
	},
);

it("keeps Kataster disconnected when a prior read fails", async () => {
	await db.insert(externalConnections).values({
		userId,
		provider: "kataster",
		status: "active",
		encryptedSecret: encryptSecret(JSON.stringify({ token: "test" })),
	});
	vi.stubGlobal("fetch", async () => {
		await disconnectKataster(userId);
		throw new Error("offline");
	});
	await expect(getKatasterSummary(userId)).rejects.toThrow();
	const row = await db.query.externalConnections.findFirst({
		where: eq(externalConnections.userId, userId),
	});
	expect(row?.status).toBe("disconnected");
});

it("detects callback bookings and later promotions once, without reporting new inserts", async () => {
	const state = randomUUID();
	const [bank] = await db
		.insert(bankConnections)
		.values({
			userId,
			provider: "enable-banking",
			institutionName: "Testbank",
			status: "pending",
			providerConnectionId: state,
			encryptedSecret: encryptSecret(JSON.stringify({ state })),
		})
		.returning();
	await storeEnableBankingCredential(userId, {
		applicationId: randomUUID(),
		privateKeyPem: generateKeyPairSync("rsa", { modulusLength: 2048 })
			.privateKey.export({ format: "pem", type: "pkcs8" })
			.toString(),
	});
	let stage = 0;
	const today = todayIso();
	const names = ["Teststrom", "Testabo", "Testmiete"];
	vi.stubGlobal("fetch", async (url: string) => {
		const path = new URL(url).pathname;
		if (path === "/sessions")
			return Response.json({ session_id: "test", accounts: ["test-uid"] });
		if (path.endsWith("/details"))
			return Response.json({ account_id: { iban: "DE123" }, currency: "EUR" });
		if (path.endsWith("/balances")) return Response.json({ balances: [] });
		if (path.endsWith("/transactions"))
			return Response.json({
				transactions: names.flatMap((name, i) =>
					[0, 1, 2, 3].map((month) => ({
						entry_reference: `${name}-${month}`,
						booking_date: addMonths(today, -month),
						transaction_amount: { amount: "20", currency: "EUR" },
						credit_debit_indicator: "DBIT",
						creditor: { name },
						remittance_information: [name],
						status: i <= stage ? "BOOK" : "PDNG",
					})),
				),
			});
		throw new Error("Unexpected request");
	});
	const detected = async () =>
		(
			await db.query.recurringPayments.findMany({
				where: (t, { eq }) => eq(t.userId, userId),
			})
		).length;
	expect(await completeEnableBankingConnection(state, "test")).toMatchObject({
		imported: 12,
		promoted: 0,
	});
	expect(await detected()).toBe(1);
	stage = 1;
	expect(await syncConnection(userId, bank.id)).toMatchObject({
		imported: 0,
		promoted: 4,
	});
	expect(await detected()).toBe(2);
	stage = 2;
	await db
		.update(bankConnections)
		.set({
			lastSyncAt: new Date(0),
			automaticRetryAt: new Date(Date.now() + 3600000),
		})
		.where(eq(bankConnections.id, bank.id));
	expect(await syncDueConnections(userId)).toMatchObject({ attempted: 0 });
	await expect(syncConnection(userId, bank.id)).rejects.toMatchObject({
		code: "TOO_MANY_REQUESTS",
	});
	await db
		.update(bankConnections)
		.set({ automaticRetryAt: new Date(0) })
		.where(eq(bankConnections.id, bank.id));
	expect(await syncDueConnections(userId)).toMatchObject({
		imported: 0,
		promoted: 4,
		succeeded: 1,
	});
	expect(await detected()).toBe(3);
	expect(await syncConnection(userId, bank.id)).toMatchObject({
		imported: 0,
		promoted: 0,
	});
	expect(await detected()).toBe(3);
});
