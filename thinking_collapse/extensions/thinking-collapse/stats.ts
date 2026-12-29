/**
 * Run accounting for thinking-collapse.
 *
 * A "run" spans from the first `agent_start` after idle to `agent_settled`. Retries and queued
 * follow-ups that pi runs back-to-back belong to the same run.
 */

export type Activity =
	| { kind: "starting" }
	| { kind: "thinking" }
	| { kind: "writing" }
	| { kind: "tool"; label: string }
	| { kind: "idle" };

export interface RunStats {
	runId: string;
	startedAt: number;
	endedAt?: number;
	aborted?: boolean;
	/** Accumulated thinking time in ms. Negative when unknown (runs restored from the session). */
	thinkingMs: number;
	thinkingBlocks: number;
	tools: number;
	toolErrors: number;
	/** Sum of tool execution time in ms, when pi reported durations. */
	toolMs: number;
	byName: Record<string, number>;
	turns: number;
}

export interface ActiveRun {
	stats: RunStats;
	activity: Activity;
	thinkingSince?: number;
	runningTools: number;
}

export function createRunStats(runId: string, now: number): RunStats {
	return {
		runId,
		startedAt: now,
		thinkingMs: 0,
		thinkingBlocks: 0,
		tools: 0,
		toolErrors: 0,
		toolMs: 0,
		byName: {},
		turns: 0,
	};
}

function newRunId(): string {
	return globalThis.crypto.randomUUID();
}

/** `4.2s` style is too noisy for a summary: whole seconds, then `1m 20s`, `2h 3m`. */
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

/** `mcp__server__tool` → `server/tool`; other names as is. */
export function shortToolName(toolName: string): string {
	const match = /^mcp__([^_]+)__(.+)$/.exec(toolName);
	return match ? `${match[1]}/${match[2]}` : toolName;
}

/** `read ×3, edit, bash ×2`; the busiest tools first, at most `max` names. */
export function formatToolBreakdown(byName: Record<string, number>, max = 4): string {
	const entries = Object.entries(byName).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
	const shown = entries
		.slice(0, max)
		.map(([name, count]) => (count > 1 ? `${shortToolName(name)} ×${count}` : shortToolName(name)));
	const rest = entries.length - shown.length;
	return rest > 0 ? `${shown.join(", ")} +${rest} more` : shown.join(", ");
}

function shortenPath(path: string): string {
	const home = process.env.HOME;
	if (home && path.startsWith(home)) return `~${path.slice(home.length)}`;
	return path.replace(/^\.\//, "");
}

function clip(text: string, max: number): string {
	return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** Short human label for a tool call, used in the live line: `read src/a.ts`, `$ npm test`. */
export function describeToolCall(toolName: string, args: unknown): string {
	const input = args && typeof args === "object" && !Array.isArray(args) ? (args as Record<string, unknown>) : {};
	const text = (value: unknown) => (typeof value === "string" ? value : "");
	switch (toolName) {
		case "read": {
			const range = typeof input.offset === "number" ? `:${input.offset}` : "";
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

export class RunTracker {
	active: ActiveRun | undefined;
	readonly finished = new Map<string, RunStats>();

	reset(): void {
		this.active = undefined;
		this.finished.clear();
	}

	/** Start a run, or continue the one in progress. `created` tells whether it started now. */
	start(now: number): { run: RunStats; created: boolean } {
		if (this.active) return { run: this.active.stats, created: false };
		const stats = createRunStats(newRunId(), now);
		this.active = { stats, activity: { kind: "starting" }, runningTools: 0 };
		return { run: stats, created: true };
	}

	turn(): void {
		if (this.active) this.active.stats.turns++;
	}

	/** Assistant stream event: tracks thinking time and what the agent is doing right now. */
	onStreamEvent(type: string, now: number): void {
		const run = this.active;
		if (!run) return;
		switch (type) {
			case "thinking_start":
			case "thinking_delta":
				// Providers differ: some emit thinking_start, some only deltas. Count a block per open segment.
				if (run.thinkingSince === undefined) {
					run.thinkingSince = now;
					run.stats.thinkingBlocks++;
				}
				run.activity = { kind: "thinking" };
				break;
			case "thinking_end":
				this.closeThinking(now);
				run.activity = { kind: "idle" };
				break;
			case "text_start":
			case "text_delta":
				this.closeThinking(now);
				run.activity = { kind: "writing" };
				break;
			case "toolcall_start":
			case "toolcall_delta":
			case "done":
			case "error":
				this.closeThinking(now);
				break;
		}
	}

	closeThinking(now: number): void {
		const run = this.active;
		if (!run || run.thinkingSince === undefined) return;
		run.stats.thinkingMs += Math.max(0, now - run.thinkingSince);
		run.thinkingSince = undefined;
	}

	/** Thinking time so far, including a segment that is still streaming. */
	thinkingElapsed(now: number): number {
		const run = this.active;
		if (!run) return 0;
		return run.stats.thinkingMs + (run.thinkingSince === undefined ? 0 : Math.max(0, now - run.thinkingSince));
	}

	toolStarted(toolName: string, label: string): void {
		const run = this.active;
		if (!run) return;
		run.stats.tools++;
		run.stats.byName[toolName] = (run.stats.byName[toolName] ?? 0) + 1;
		run.runningTools++;
		run.activity = { kind: "tool", label };
	}

	toolEnded(isError: boolean, durationMs: number | undefined): void {
		const run = this.active;
		if (!run) return;
		if (isError) run.stats.toolErrors++;
		if (durationMs !== undefined) run.stats.toolMs += durationMs;
		run.runningTools = Math.max(0, run.runningTools - 1);
		if (run.runningTools === 0 && run.activity.kind === "tool") run.activity = { kind: "idle" };
	}

	/** End the run. Returns its stats, or undefined when nothing was running. */
	settle(aborted: boolean, now: number): RunStats | undefined {
		const run = this.active;
		if (!run) return undefined;
		this.closeThinking(now);
		run.stats.endedAt = now;
		run.stats.aborted = aborted;
		this.active = undefined;
		this.finished.set(run.stats.runId, run.stats);
		return run.stats;
	}
}
