import { definePlugin } from "nitro";
import { logger } from "./logger";
import { runOwnerAutomation } from "./services/automation";

export default definePlugin((app) => {
	if (
		process.env.NODE_ENV !== "production" ||
		process.env.FORTUNA_AUTOMATION === "off"
	)
		return;
	let stopped = false;
	async function tick() {
		try {
			await runOwnerAutomation();
		} catch {
			logger.warn("Background worker failed", {
				event: "automation.worker.failed",
			});
		}
		if (!stopped) timer = setTimeout(tick, 60000);
	}
	let timer = setTimeout(tick, 5000);
	app.hooks.hook("close", () => {
		stopped = true;
		clearTimeout(timer);
	});
});
