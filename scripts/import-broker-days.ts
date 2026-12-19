import { eq } from "drizzle-orm";
import { db, pool } from "../src/server/db";
import { user } from "../src/server/db/auth-schema";
import { storeBrokerDays } from "../src/server/services/broker-days";

try {
	const owner = await db.query.user.findFirst({
		where: eq(user.email, process.env.OWNER_EMAIL?.trim().toLowerCase() ?? ""),
	});
	if (!owner) throw new Error();
	let input = "";
	process.stdin.setEncoding("utf8");
	for await (const chunk of process.stdin) {
		input += chunk;
		if (input.length > 3000000) throw new Error();
	}
	const rows = JSON.parse(input);
	await storeBrokerDays(owner.id, rows, "statement");
	console.log("Imported broker days", rows.length);
} catch {
	console.error("Broker history import failed");
	process.exitCode = 1;
} finally {
	await pool.end();
}
