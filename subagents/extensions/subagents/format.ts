/** Formatting shared by the widget, the panel and the tool rows. */

/** `4.2s` is too noisy for a summary: whole seconds, then `1m 20s`, `2h 3m`. */
export function formatDuration(ms: number): string {
	const total = Math.max(0, Math.floor(ms / 1000));
	if (total < 60) return `${total}s`;
	const minutes = Math.floor(total / 60);
	const seconds = total % 60;
	if (minutes < 60) return seconds ? `${minutes}m ${seconds}s` : `${minutes}m`;
	const hours = Math.floor(minutes / 60);
	const rest = minutes % 60;
	return rest ? `${hours}h ${rest}m` : `${hours}h`;
}

/** `980`, `1.2k`, `48k`, `1.3M`; empty for zero. */
export function formatTokens(count: number): string {
	if (!count || count < 0) return "";
	if (count < 1000) return `${count}`;
	if (count < 10_000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1_000_000) return `${Math.round(count / 1000)}k`;
	return `${(count / 1_000_000).toFixed(1)}M`;
}

export function formatCost(cost: number): string {
	if (!cost || cost < 0) return "";
	return cost < 0.01 ? `$${cost.toFixed(4)}` : `$${cost.toFixed(2)}`;
}

/** Token and cost totals of a run, in the shape pi reports usage. */
export interface UsageTotals {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	totalTokens: number;
	cost: number;
}

export function createUsage(): UsageTotals {
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: 0 };
}

/** Adds a provider usage report (`message.usage`, with a nested cost) or another totals object to `total`. */
export function addUsage(
	total: UsageTotals,
	usage: {
		input?: number;
		output?: number;
		cacheRead?: number;
		cacheWrite?: number;
		totalTokens?: number;
		cost?: number | { total?: number };
	},
): void {
	total.input += usage.input ?? 0;
	total.output += usage.output ?? 0;
	total.cacheRead += usage.cacheRead ?? 0;
	total.cacheWrite += usage.cacheWrite ?? 0;
	total.totalTokens += usage.totalTokens ?? 0;
	total.cost += typeof usage.cost === "number" ? usage.cost : (usage.cost?.total ?? 0);
}

/** `↑48k ↓3k · $0.02`, only the parts that are non-zero. */
export function formatUsage(usage: UsageTotals): string {
	const parts: string[] = [];
	const input = usage.input + usage.cacheRead + usage.cacheWrite;
	const inputTokens = formatTokens(input);
	if (inputTokens) parts.push(`↑${inputTokens}`);
	const outputTokens = formatTokens(usage.output);
	if (outputTokens) parts.push(`↓${outputTokens}`);
	const cost = formatCost(usage.cost);
	if (cost) parts.push(cost);
	return parts.join(" ");
}

/** What of `current` is not in `seen` yet; field by field, never below zero. */
export function usageDelta(current: UsageTotals, seen: UsageTotals | undefined): UsageTotals {
	const rest = (now: number, before: number) => Math.max(0, now - before);
	return {
		input: rest(current.input, seen?.input ?? 0),
		output: rest(current.output, seen?.output ?? 0),
		cacheRead: rest(current.cacheRead, seen?.cacheRead ?? 0),
		cacheWrite: rest(current.cacheWrite, seen?.cacheWrite ?? 0),
		totalTokens: rest(current.totalTokens, seen?.totalTokens ?? 0),
		cost: rest(current.cost, seen?.cost ?? 0),
	};
}

/** The totals as a pi `Usage`, for the tool result accounting. */
export function toPiUsage(total: UsageTotals): {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	totalTokens: number;
	cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
} {
	return {
		input: total.input,
		output: total.output,
		cacheRead: total.cacheRead,
		cacheWrite: total.cacheWrite,
		totalTokens: total.totalTokens,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: total.cost },
	};
}

/** `mcp__server__tool` → `server/tool`; other names as is. */
export function shortToolName(toolName: string): string {
	const match = /^mcp__([^_]+)__(.+)$/.exec(toolName);
	return match ? `${match[1]}/${match[2]}` : toolName;
}

export function shortenPath(path: string): string {
	const home = process.env.HOME;
	if (home && path.startsWith(home)) return `~${path.slice(home.length)}`;
	return path.replace(/^\.\//, "");
}

export function clip(text: string, max: number): string {
	if (text.length <= max) return text;
	return `${text.slice(0, Math.max(0, max - 1))}…`;
}

/** Short human label for a tool call: `read src/a.ts:1-40`, `$ npm test`, `grep pattern`. */
export function describeToolCall(toolName: string, args: unknown): string {
	const input = args && typeof args === "object" && !Array.isArray(args) ? (args as Record<string, unknown>) : {};
	const text = (value: unknown) => (typeof value === "string" ? value : "");
	switch (toolName) {
		case "read": {
			const range =
				typeof input.offset === "number" && typeof input.limit === "number"
					? `:${input.offset}-${input.offset + input.limit - 1}`
					: typeof input.offset === "number"
						? `:${input.offset}`
						: "";
			return clip(`read ${shortenPath(text(input.path))}${range}`, 60);
		}
		case "bash":
			return clip(`$ ${text(input.command)}`, 60);
		case "edit":
		case "write":
			return clip(`${toolName} ${shortenPath(text(input.path))}`, 60);
		case "grep":
			return clip(`grep ${text(input.pattern)}`, 60);
		case "find":
			return clip(`find ${text(input.pattern)}`, 60);
		case "ls":
			return clip(`ls ${shortenPath(text(input.path) || ".")}`, 60);
		default: {
			const first = Object.values(input).find((value) => typeof value === "string");
			const name = shortToolName(toolName);
			return first ? clip(`${name} ${first}`, 60) : name;
		}
	}
}

/** First text part of a tool result content, clipped for a preview. */
export function resultText(result: unknown, max = 400): string {
	const content = (result as { content?: unknown } | undefined)?.content;
	if (!Array.isArray(content)) return "";
	const text = content
		.filter((item) => item && typeof item === "object" && (item as { type?: string }).type === "text")
		.map((item) => (item as { text?: string }).text ?? "")
		.join("\n");
	return clip(text.trim(), max);
}

export function plural(count: number, one: string, many = `${one}s`): string {
	return `${count} ${count === 1 ? one : many}`;
}

/** `*` → `text`, `**bold**` → plain: a one-line label for text that may contain markdown. */
export function firstLine(text: string, max = 80): string {
	const line = text.trim().split("\n").find((l) => l.trim()) ?? "";
	return clip(line.replace(/^[#>*`\-\s]+/, ""), max);
}
