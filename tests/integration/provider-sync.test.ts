import { generateKeyPairSync, randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { addMonths, todayIso } from "@/domain/dates";
import { encryptSecret } from "@/server/crypto";
import { db, pool } from "@/server/db";
import { user } from "@/server/db/auth-schema";
import {
	automationJobs,
	bankConnections,
	externalConnections,
} from "@/server/db/schema";
import { runAutomation } from "@/server/services/automation";
import {
	syncConnection,
	syncDueConnections,
} from "@/server/services/connections";
import { completeEnableBankingConnection } from "@/server/services/enable-banking";
import {
	disconnectKataster,
	getKatasterSummary,
	storeKatasterConnection,
} from "@/server/services/kataster";
import { storeEnableBankingCredential } from "@/server/services/provider-credentials";
import {
	beginRemiseConnection,
	cancelRemiseConnection,
	completeRemiseConnection,
	disconnectRemise,
	failRemiseConnection,
	getRemiseConnectionStatus,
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
	vi.restoreAllMocks();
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
	let sentPresence = false;
	let denied = 0;
	let calls = 0;
	const today = todayIso();
	const names = ["Teststrom", "Testabo", "Testmiete"];
	vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
		calls++;
		if (
			Array.from(new Headers(init?.headers).keys()).some((name) =>
				name.startsWith("psu-"),
			)
		)
			sentPresence = true;
		if (denied) return Response.json({}, { status: denied });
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

	expect(sentPresence).toBe(false);
	const before = calls;
	await expect(syncConnection(userId, bank.id)).rejects.toMatchObject({
		code: "TOO_MANY_REQUESTS",
	});
	expect(calls).toBe(before);
	const where = eq(bankConnections.id, bank.id);
	await db
		.update(bankConnections)
		.set({ backgroundReads: [0], lastSyncAt: new Date(0) })
		.where(where);
	denied = 429;
	expect(await syncDueConnections(userId)).toMatchObject({ failed: 1 });
	const limited = calls;
	expect(await syncDueConnections(userId)).toMatchObject({ attempted: 0 });
	expect(calls).toBe(limited);
	const stored = await db.query.bankConnections.findFirst({ where });
	expect(stored?.backgroundReads).toHaveLength(1);
	expect(stored?.automaticRetryAt?.getTime()).toBeGreaterThan(
		Date.now() + 5 * 3600000,
	);
	await db
		.update(bankConnections)
		.set({ automaticRetryAt: null, updatedAt: new Date(0) })
		.where(where);
	denied = 401;
	expect(await syncDueConnections(userId)).toMatchObject({ failed: 1 });
	expect((await db.query.bankConnections.findFirst({ where }))?.status).toBe(
		"expired",
	);
	expect(await syncDueConnections(userId)).toMatchObject({ attempted: 0 });
});

it("stops scheduled MCP reads after access is denied and never uses trading credentials", async () => {
	const token = encryptSecret(
		JSON.stringify({
			kind: "token",
			accessToken: "fixture",
			refreshToken: "fixture",
			expiresAt: Date.now() + 3600000,
		}),
	);
	await db.insert(externalConnections).values([
		{ userId, provider: "remise", status: "active", encryptedSecret: token },
		{
			userId,
			provider: "kataster",
			status: "active",
			encryptedSecret: encryptSecret(JSON.stringify({ token: "fixture" })),
		},
		{
			userId,
			provider: "scalable_trading_cli",
			status: "active",
			encryptedSecret: token,
		},
	]);
	const reads: string[] = [];
	vi.stubGlobal("fetch", async (input: URL | string | Request) => {
		const url = new URL(input instanceof Request ? input.url : input);
		if (url.pathname.includes("mcp")) reads.push(url.hostname);
		return Response.json({}, { status: 401 });
	});
	await Promise.all([runAutomation(userId), runAutomation(userId)]);
	expect(reads.sort()).toEqual(["app.remise.pdcd.net", "kataster.pdcd.net"]);
	const states = await db
		.select({
			provider: externalConnections.provider,
			status: externalConnections.status,
		})
		.from(externalConnections)
		.where(eq(externalConnections.userId, userId));
	expect(Object.fromEntries(states.map((r) => [r.provider, r.status]))).toEqual(
		{ kataster: "expired", remise: "expired", scalable_trading_cli: "active" },
	);
	await db
		.update(automationJobs)
		.set({ nextAt: new Date(0) })
		.where(eq(automationJobs.userId, userId));
	await runAutomation(userId);
	expect(reads).toHaveLength(2);
});

it.each([
	["inventory", "invalid_grant", "error"],
	["refresh", "temporarily_unavailable", "error"],
	["refresh", "server_error", "error"],
	["refresh", "invalid_grant", "expired"],
	["refresh", "invalid_client", "expired"],
	["refresh", "unknown", "expired"],
])("handles Remise %s HTTP 400 (%s) as %s", async (stage, error, expected) => {
	await db.insert(externalConnections).values({
		userId,
		provider: "remise",
		status: "active",
		clientId: "test",
		encryptedSecret: encryptSecret(
			JSON.stringify({
				kind: "token",
				accessToken: "fixture",
				refreshToken: "fixture",
				expiresAt: stage === "refresh" ? 0 : Date.now() + 3600000,
			}),
		),
	});
	const request = vi.fn(async () =>
		Response.json(
			{ error, error_description: "private detail" },
			{ status: 400 },
		),
	);
	vi.stubGlobal("fetch", request);
	await expect(syncRemiseConnection(userId)).rejects.toThrow("HTTP 400");
	const row = await db.query.externalConnections.findFirst({
		where: eq(externalConnections.userId, userId),
	});
	expect(row?.status).toBe(expected);
	expect(row?.lastError).not.toContain("private detail");
	await expect(syncRemiseConnection(userId)).rejects.toThrow();
	expect(request).toHaveBeenCalledTimes(expected === "error" ? 2 : 1);
});

function mockTools(payload: Record<string, unknown>) {
	vi.spyOn(Client.prototype, "connect").mockResolvedValue(undefined);
	return vi
		.spyOn(Client.prototype, "callTool")
		.mockImplementation(async ({ name }) => ({
			content: [{ type: "text", text: JSON.stringify(payload[name]) }],
		}));
}

it("restores the original Remise session across retries and commits a verified inventory once", async () => {
	const original = encryptSecret(
		JSON.stringify({ kind: "token", accessToken: "fixture" }),
	);
	await db.insert(externalConnections).values({
		userId,
		provider: "remise",
		clientId: "original",
		providerConnectionId: "original",
		status: "expired",
		encryptedSecret: original,
	});
	const row = () =>
		db.query.externalConnections.findFirst({
			where: eq(externalConnections.userId, userId),
		});
	vi.stubGlobal("fetch", async (url: string) =>
		Response.json(
			url.endsWith("/register")
				? { client_id: "replacement" }
				: { access_token: "fixture", refresh_token: "fixture" },
		),
	);
	const begin = async () => {
		const url = new URL((await beginRemiseConnection(userId)).redirectUrl);
		expect(url.searchParams.get("scope")).toBe("remise:read offline_access");
		expect(url.searchParams.get("code_challenge_method")).toBe("S256");
		return String(url.searchParams.get("state"));
	};
	const status = () => getRemiseConnectionStatus(userId);
	const first = await begin();
	const attempt = (await status()).attempt;
	const second = await begin();
	await cancelRemiseConnection(userId, String(attempt));
	await failRemiseConnection(first, "Abgebrochen");
	await expect(completeRemiseConnection(first, "fixture")).rejects.toThrow();
	expect((await row())?.providerConnectionId).toBe(second);
	await cancelRemiseConnection(userId, String((await status()).attempt));
	expect(await row()).toMatchObject({
		status: "expired",
		clientId: "original",
		encryptedSecret: original,
	});
	await failRemiseConnection(await begin(), "Abgebrochen");
	expect((await row())?.encryptedSecret).toBe(original);
	const timestamp = new Date().toISOString();
	const tools = mockTools({
		remise_fortuna_sync: {
			mode: "fortuna-sync",
			observedAt: timestamp,
			currency: "EUR",
			items: [
				{
					slug: "test",
					sku: "item",
					title: "Test",
					lifecycle: "published",
					quantity: 1,
					valuation: 12,
					valuationBasis: "target-price",
					acquisitionCost: null,
					updatedAt: timestamp,
				},
			],
		},
	});
	tools.mockRejectedValueOnce(new Error("offline"));
	const failed = await begin();
	await expect(completeRemiseConnection(failed, "fixture")).rejects.toThrow();
	await failRemiseConnection(failed, "Fehler");
	expect((await row())?.encryptedSecret).toBe(original);
	for (let i = 0; i < 2; i++) {
		const state = await begin();
		await completeRemiseConnection(state, "fixture");
		await failRemiseConnection(state, "Fehler");
		expect(await status()).toMatchObject({
			configured: true,
			status: "active",
			assetCount: 1,
		});
	}
});

it("checks Kataster before replacing credentials and refuses a late renewal after disconnect", async () => {
	const original = encryptSecret("{}");
	await db.insert(externalConnections).values({
		userId,
		provider: "kataster",
		status: "expired",
		encryptedSecret: original,
	});
	const row = () =>
		db.query.externalConnections.findFirst({
			where: eq(externalConnections.userId, userId),
		});
	const period = "2026-12";
	const totals = {
		period,
		totalCostCents: 100,
		totalChargeCents: 120,
		totalMarginCents: 20,
	};
	const tools = mockTools({
		overview: { ...totals, resources: 2 },
		margin_summary: { ...totals, rows: [], unallocatedCostCents: 100 },
		billing_readiness: {
			period,
			ready: true,
			unassigned: [],
			unpriced: [],
			uncoveredPools: [],
		},
	});
	const save = () =>
		storeKatasterConnection(userId, {
			baseUrl: "https://example.invalid",
			token: "fixture".repeat(5),
		});
	tools.mockRejectedValueOnce(new Error("offline"));
	await expect(save()).rejects.toThrow();
	expect((await row())?.encryptedSecret).toBe(original);
	await save();
	await save();
	expect(await getKatasterSummary(userId)).toMatchObject({
		resources: 2,
		openIncidents: undefined,
		workerAlive: undefined,
		assetStatus: undefined,
	});
	tools.mockImplementationOnce(async () => {
		await disconnectKataster(userId);
		return {
			content: [
				{
					type: "text",
					text: JSON.stringify({
						...totals,
						rows: [],
						unallocatedCostCents: 100,
					}),
				},
			],
		};
	});
	await expect(save()).rejects.toThrow("geändert");
	expect((await row())?.status).toBe("disconnected");
});
