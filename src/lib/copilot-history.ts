export const HISTORY_MESSAGES = 10;
export const HISTORY_CHARACTERS = 4_000;

// Keep both the subject and the closing question when a thread needs recovery.
export function copilotHistory(
	messages: readonly { role: "user" | "assistant"; content: string }[],
) {
	const gap = "\n[gekürzt]\n";
	const half = HISTORY_CHARACTERS / 2;
	return messages
		.filter(({ content }) => content.trim())
		.slice(-HISTORY_MESSAGES)
		.map(({ role, content }) => ({
			role,
			content:
				content.length <= HISTORY_CHARACTERS
					? content
					: content.slice(0, half) + gap + content.slice(gap.length - half),
		}));
}
