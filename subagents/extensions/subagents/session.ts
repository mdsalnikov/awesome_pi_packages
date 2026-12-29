/**
 * Reads a child's session file (JSONL, pi's session format) into transcript items. Used for runs
 * restored after a reload, whose live transcript is no longer in memory.
 */
import { readFile } from "node:fs/promises";
import { describeToolCall, resultText } from "./format.ts";
import type { Item, ToolItem } from "./runs.ts";

interface SessionEntry {
	type?: string;
	timestamp?: string;
	message?: {
		role?: string;
		content?: unknown;
		toolCallId?: string;
		toolName?: string;
		isError?: boolean;
	};
}

function timeOf(entry: SessionEntry): number {
	return Date.parse(entry.timestamp ?? "") || Date.now();
}

export async function readSessionItems(file: string): Promise<Item[]> {
	const text = await readFile(file, "utf8");
	const items: Item[] = [];
	const tools = new Map<string, ToolItem>();
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		let entry: SessionEntry;
		try {
			entry = JSON.parse(line) as SessionEntry;
		} catch {
			continue;
		}
		if (entry.type !== "message" || !entry.message) continue;
		const message = entry.message;
		const at = timeOf(entry);
		if (message.role === "user") {
			const content = message.content;
			const text =
				typeof content === "string"
					? content
					: Array.isArray(content)
						? (content as Array<{ type?: string; text?: string }>)
								.filter((part) => part.type === "text")
								.map((part) => part.text ?? "")
								.join("\n")
						: "";
			if (text) items.push({ kind: "message", from: items.length === 0 ? "task" : "agent", mode: "prompt", text, at });
			continue;
		}
		if (message.role === "assistant") {
			const parts = Array.isArray(message.content) ? (message.content as Array<Record<string, unknown>>) : [];
			for (const part of parts) {
				if (part.type === "thinking") {
					items.push({ kind: "thinking", text: String(part.thinking ?? ""), startedAt: at, endedAt: at });
				} else if (part.type === "text") {
					items.push({ kind: "text", text: String(part.text ?? ""), partial: false, at });
				} else if (part.type === "toolCall") {
					const call = part as unknown as { id: string; name: string; arguments: unknown };
					const item: ToolItem = {
						kind: "tool",
						callId: call.id,
						name: call.name,
						args: call.arguments,
						label: describeToolCall(call.name, call.arguments),
					};
					tools.set(call.id, item);
					items.push(item);
				}
			}
			continue;
		}
		if (message.role === "toolResult") {
			const item = message.toolCallId ? tools.get(message.toolCallId) : undefined;
			if (!item) continue;
			item.endedAt = at;
			item.startedAt = at - (typeof (message as { durationMs?: unknown }).durationMs === "number" ? Number((message as { durationMs?: number }).durationMs) : 0);
			item.isError = message.isError === true;
			item.preview = resultText({ content: message.content }, 2000);
		}
	}
	return items;
}
