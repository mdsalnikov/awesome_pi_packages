/**
 * The run summary entry: one line above the run's first assistant message, live while the run is
 * in progress and final afterwards.
 */
import type { EntryRenderOptions, Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth, type Component } from "@earendil-works/pi-tui";
import { formatDuration, formatToolBreakdown, type ActiveRun, type RunStats } from "./stats.ts";

/** Marker appended at `agent_start`. Rendered in the transcript. */
export const RUN_ENTRY = "thinking-collapse/run";
/** Stats appended at `agent_settled`. Never rendered; restores the summary after a reload. */
export const SUMMARY_ENTRY = "thinking-collapse/summary";

export interface RunEntryData {
	runId: string;
	startedAt: number;
}

export type SummaryEntryData = RunStats;

/** Recomputes its lines on every render, so timers tick without invalidation. */
export class RunLine implements Component {
	constructor(private readonly build: (width: number) => string[]) {}

	render(width: number): readonly string[] {
		return this.build(width).map((line) => truncateToWidth(line, width));
	}

	invalidate(): void {}
}

/** `ctrl+t thinking · ctrl+o steps`, following the user's keybindings. */
function keyHint(options: EntryRenderOptions, theme: Theme): string {
	const parts: string[] = [];
	const thinking = options.keyText("app.thinking.toggle");
	const steps = options.keyText("app.tools.expand");
	if (thinking) parts.push(`${thinking} thinking`);
	if (steps) parts.push(`${steps} steps`);
	return parts.length > 0 ? theme.fg("dim", parts.join(" · ")) : "";
}

/** Body and hint on one line when they fit, otherwise the hint on its own line. */
function layout(body: string, hint: string, width: number): string[] {
	if (!hint) return [body];
	const gap = width - visibleWidth(body) - visibleWidth(hint);
	if (gap >= 2) return [`${body}${" ".repeat(gap)}${hint}`];
	return [body, `  ${hint}`];
}

function toolsPart(stats: RunStats): string {
	if (stats.tools === 0) return "";
	const count = `${stats.tools} ${stats.tools === 1 ? "tool" : "tools"}`;
	return `${count} (${formatToolBreakdown(stats.byName)})`;
}

function join(parts: string[]): string {
	return parts.filter(Boolean).join(" · ");
}

/** `● Thinking 12s · 2 tools (read ×2)` / `● read src/a.ts · 1m 20s · 7 tools (…)` */
export function liveLines(
	run: ActiveRun,
	thinkingMs: number,
	options: EntryRenderOptions,
	theme: Theme,
	now: number,
	width: number,
): string[] {
	let head: string;
	switch (run.activity.kind) {
		case "thinking":
			head = `Thinking ${formatDuration(thinkingMs)}`;
			break;
		case "tool":
			head = run.activity.label;
			break;
		case "writing":
			head = "Writing…";
			break;
		case "starting":
			head = "Starting…";
			break;
		case "idle":
			head = "Working";
			break;
	}
	// While thinking, the thinking clock is the number that matters; elsewhere it is the elapsed time.
	const elapsed = run.activity.kind === "thinking" ? "" : formatDuration(now - run.stats.startedAt);
	const body = `${theme.fg("accent", "●")} ${theme.fg("muted", join([head, elapsed, toolsPart(run.stats)]))}`;
	return layout(body, keyHint(options, theme), width);
}

/** `✻ Worked for 1m 20s · thought 42s · 7 tools (read ×3, edit ×2, bash ×2)` */
export function finalLines(
	stats: RunStats | undefined,
	options: EntryRenderOptions,
	theme: Theme,
	width: number,
): string[] {
	if (!stats) return [];
	const wall = stats.endedAt !== undefined ? stats.endedAt - stats.startedAt : 0;
	const thought = stats.thinkingMs > 0;
	const parts: string[] = [];
	if (stats.aborted) parts.push(`Interrupted after ${formatDuration(wall)}`);
	else if (stats.tools === 0 && thought) parts.push(`Thought for ${formatDuration(stats.thinkingMs)}`);
	else parts.push(`Worked for ${formatDuration(wall)}`);
	if (stats.tools > 0 && thought) parts.push(`thought ${formatDuration(stats.thinkingMs)}`);
	parts.push(toolsPart(stats));

	const glyph = stats.aborted ? theme.fg("warning", "⚠") : theme.fg("accent", "✻");
	let body = `${glyph} ${theme.fg("muted", join(parts))}`;
	if (stats.toolErrors > 0) body += theme.fg("warning", ` · ${stats.toolErrors} failed`);
	return layout(body, keyHint(options, theme), width);
}
