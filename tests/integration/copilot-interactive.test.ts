import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { eq } from "drizzle-orm";
import { expect, it, vi } from "vitest";
import { db, pool } from "@/server/db";
import { user } from "@/server/db/auth-schema";
import { copilotThreads } from "@/server/db/schema";
import { createAccount } from "@/server/services/accounts";
import { createCategory } from "@/server/services/categories";
import {
	COPILOT_TOOLSET_VERSION,
	streamCopilot,
} from "@/server/services/copilot";
import {
	insertTransactions,
	listTransactions,
} from "@/server/services/transactions";

vi.mock("node:fs/promises", async (importOriginal) => ({
	...(await importOriginal<typeof import("node:fs/promises")>()),
	mkdir: vi.fn(),
	rm: vi.fn(),
	writeFile: vi.fn(),
}));
vi.mock("node:child_process", async (importOriginal) => ({
	...(await importOriginal<typeof import("node:child_process")>()),
	spawn: () => child,
}));
const child = Object.assign(new EventEmitter(), {
	stdin: new PassThrough(),
	stdout: new PassThrough(),
	stderr: new PassThrough(),
});
const threadId = "replacement";
function send(message: unknown) {
	child.stdout.write(`${JSON.stringify(message)}\n`);
}
function call(id: number, tool: string, args: unknown) {
	send({
		id,
		method: "item/tool/call",
		params: { threadId, tool, arguments: args },
	});
}

it.runIf(process.env.FORTUNA_INTEGRATION_TEST === "1")(
	"recovers a lost thread and categorises a booking on page two",
	async () => {
		const userId = randomUUID();
		try {
			await db.insert(user).values({
				id: userId,
				name: "Demo",
				email: `${userId}@example.invalid`,
			});
			await db.insert(copilotThreads).values({
				userId,
				threadId: "lost",
				toolsetVersion: COPILOT_TOOLSET_VERSION,
			});
			const category = await createCategory(userId, { name: "Testkategorie" });
			const account = await createAccount(userId, {
				name: "Demo",
				type: "current",
				currency: "EUR",
				iban: "DE00000000000000000000",
			});
			await insertTransactions(
				userId,
				account.id,
				Array.from({ length: 101 }, (_, index) => ({
					bookingDate: "2026-01-01",
					amountMinor: -100 - index,
					description: "Test",
					currency: "EUR",
				})),
				{ importSource: "manual" },
			);
			let resumed = false;
			let prompt = "";
			let categoryId = "";
			let bookingId = "";
			const responses: string[] = [];
			child.stdin.on("data", (chunk) => {
				const { id, method, params, result } = JSON.parse(chunk.toString());
				if (method === "thread/resume") {
					resumed = true;
					send({ id, error: { message: "missing" } });
					return;
				}
				if (method === "thread/start") {
					send({ id, result: { thread: { id: threadId } } });
					return;
				}
				if (method === "turn/start") {
					prompt = params.input[0].text;
					send({ id, result: { turn: { id: "turn" } } });
					call(101, "get_fortuna_state", { focus: "transactions" });
					return;
				}
				if (method) {
					if (id !== undefined) send({ id, result: {} });
					return;
				}
				responses.push(JSON.stringify(result));
				const data = result.success
					? JSON.parse(result.contentItems[0].text)
					: {};
				if (id === 101) {
					categoryId = data.categories?.[0]?.id;
					call(102, "get_transactions", { offset: 100 });
				} else if (id === 102) {
					bookingId = data.bank?.[0]?.id;
					call(103, "update_transaction", { id: bookingId, categoryId });
				} else {
					send({
						method: "item/completed",
						params: {
							threadId,
							item: { type: "agentMessage", text: "Erledigt" },
						},
					});
					send({
						method: "turn/completed",
						params: { threadId, turn: { status: "completed" } },
					});
				}
			});
			await streamCopilot(
				userId,
				{
					userName: "Demo",
					question: "Ja",
					history: [{ role: "assistant", content: "Testkategorie verwenden?" }],
					attachmentIds: [],
				},
				() => {},
			);
			expect(resumed).toBe(true);
			expect(prompt).toContain("Testkategorie verwenden?");
			expect(responses.join("")).not.toContain("DE00000000000000000000");
			expect(categoryId).toBe(category.id);
			const firstPage = await listTransactions(userId, {
				limit: 100,
				sort: "date_desc",
			});
			expect(firstPage.total).toBe(101);
			expect(firstPage.rows.map((row) => row.id)).not.toContain(bookingId);
			const booked = await listTransactions(userId, {
				categoryId: category.id,
			});
			expect(booked.rows.map((row) => row.id)).toEqual([bookingId]);
			expect(booked.rows[0].categorySource).toBe("manual");
		} finally {
			child.emit("exit", 0, null);
			await db.delete(user).where(eq(user.id, userId));
			await pool.end();
		}
	},
);
