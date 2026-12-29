/**
 * thinking-collapse — collapse the agent's thinking and tool steps into one summary line.
 *
 * Review uses pi's own keybindings:
 *   ctrl+t  (app.thinking.toggle)  show / hide thinking blocks
 *   ctrl+o  (app.tools.expand)     show / hide tool rows; collapsed rows render nothing
 * On a non-Latin keyboard layout the terminal reports these keys with the layout's character, and
 * pi drops them; layout-keys.ts repairs that, so the same physical keys work on every layout.
 *
 * What the extension adds:
 *   - Tool rows are hidden while collapsed. Failed tools stay visible.
 *   - Every run (prompt → answer) gets a line above its answer: live while the agent works
 *     (`● Thinking 12s · 2 tools`), final afterwards (`✻ Worked for 1m 20s · thought 42s · 7 tools`).
 *   - Hidden thinking blocks render nothing; the summary line carries the thinking time.
 */
import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	ExtensionUIContext,
	SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { appendFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rewriteLayoutKey } from "./layout-keys.ts";
import { createRunStats, describeToolCall, formatDuration, RunTracker } from "./stats.ts";
import {
	RUN_ENTRY,
	SUMMARY_ENTRY,
	RunLine,
	finalLines,
	liveLines,
	type RunEntryData,
	type SummaryEntryData,
} from "./summary.ts";
import { createCollapseToolRenderer } from "./tool-renderer.ts";

const STATUS_KEY = "thinking-collapse";
const TICK_MS = 1000;
/** Label pi shows for a hidden thinking block. Empty: the run summary replaces it. */
const HIDDEN_THINKING_LABEL = "";
/** Live elapsed time in the footer while the agent works. Also drives the per-second repaint. */
const FOOTER_TIMER = true;
/** Repair Ctrl and Alt shortcuts on a non-Latin layout (see layout-keys.ts). */
const FIX_NON_LATIN_LAYOUT = true;
/** `/collapse keys` writes the raw key sequences it sees here for this many seconds. */
const KEYS_LOG = join(tmpdir(), "thinking-collapse-keys.log");
const KEYS_LOG_SECONDS = 15;

export default function thinkingCollapse(pi: ExtensionAPI) {
	const tracker = new RunTracker();
	let ui: ExtensionUIContext | undefined;
	let timer: ReturnType<typeof setInterval> | undefined;
	let stopKeyListener: (() => void) | undefined;
	let stopKeysLog: (() => void) | undefined;

	const inTui = (ctx: ExtensionContext) => ctx.mode === "tui";

	const stopTicker = () => {
		if (timer !== undefined) clearInterval(timer);
		timer = undefined;
	};

	/** Footer status. Setting it requests a frame, which re-renders the stateless run lines. */
	const repaint = () => {
		if (!ui) return;
		const run = tracker.active;
		const text =
			run && FOOTER_TIMER
				? ui.theme.fg("dim", `● ${formatDuration(Date.now() - run.stats.startedAt)} · ${run.stats.tools} tools`)
				: undefined;
		ui.setStatus(STATUS_KEY, text);
	};

	/** Terminal input runs through here before the editor sees it. While `/collapse keys` records,
	 * every sequence is logged as received and, when rewritten, as forwarded. */
	const onTerminalInput = (data: string): { data: string } | undefined => {
		if (stopKeysLog) {
			const rewritten = FIX_NON_LATIN_LAYOUT ? rewriteLayoutKey(data) : undefined;
			appendFileSync(KEYS_LOG, `${JSON.stringify(data)}${rewritten && rewritten !== data ? ` → ${JSON.stringify(rewritten)}` : ""}\n`);
			return undefined;
		}
		if (!FIX_NON_LATIN_LAYOUT) return undefined;
		const rewritten = rewriteLayoutKey(data);
		return rewritten === undefined ? undefined : { data: rewritten };
	};

	/** Rebuild finished runs from the current branch. A run whose summary entry is missing (interrupted by
	 * /reload or quit) is reconstructed from its tool results; its thinking time is unknown. */
	const restore = (ctx: ExtensionContext) => {
		tracker.finished.clear();
		const entries = ctx.sessionManager.getBranch();
		for (const entry of entries) {
			if (entry.type !== "custom" || entry.customType !== SUMMARY_ENTRY) continue;
			const data = entry.data as Partial<SummaryEntryData> | undefined;
			if (data?.runId) tracker.finished.set(data.runId, data as SummaryEntryData);
		}
		for (let i = 0; i < entries.length; i++) {
			const entry = entries[i];
			if (entry === undefined || entry.type !== "custom" || entry.customType !== RUN_ENTRY) continue;
			const runId = (entry.data as RunEntryData | undefined)?.runId;
			if (!runId || tracker.finished.has(runId)) continue;
			tracker.finished.set(runId, reconstruct(entries, i, runId));
		}
	};

	/** Record raw key sequences, so a layout the rewrite does not know can be added from the log. */
	const recordKeys = (ctx: ExtensionCommandContext) => {
		if (stopKeysLog) stopKeysLog();
		writeFileSync(KEYS_LOG, "");
		stopKeysLog = () => {
			stopKeysLog = undefined;
			ctx.ui.notify(`Key sequences saved to ${KEYS_LOG}`, "info");
		};
		setTimeout(() => stopKeysLog?.(), KEYS_LOG_SECONDS * 1000);
		ctx.ui.notify(
			`Recording keys for ${KEYS_LOG_SECONDS}s: press ctrl+t and ctrl+o on both layouts, then ctrl+c.`,
			"info",
		);
	};

	pi.on("session_start", async (_event, ctx) => {
		tracker.reset();
		restore(ctx);
		if (!inTui(ctx)) return;
		ui = ctx.ui;
		ctx.ui.setHiddenThinkingLabel(HIDDEN_THINKING_LABEL);
		stopKeyListener?.();
		stopKeyListener = ctx.ui.onTerminalInput(onTerminalInput);
	});

	pi.on("session_tree", async (_event, ctx) => {
		restore(ctx);
	});

	pi.on("session_shutdown", async () => {
		stopTicker();
		stopKeyListener?.();
		stopKeyListener = undefined;
		stopKeysLog = undefined;
	});

	pi.on("agent_start", async (_event, ctx) => {
		const { run, created } = tracker.start(Date.now());
		// The marker lands after the user message and before the first assistant message.
		if (created && inTui(ctx)) {
			pi.appendEntry<RunEntryData>(RUN_ENTRY, { runId: run.runId, startedAt: run.startedAt });
		}
		stopTicker();
		if (ui) timer = setInterval(repaint, TICK_MS);
		repaint();
	});

	pi.on("turn_start", async () => tracker.turn());

	pi.on("message_update", async (event) => {
		if (event.message.role === "assistant") tracker.onStreamEvent(event.assistantMessageEvent.type, Date.now());
	});

	pi.on("message_end", async (event) => {
		if (event.message.role !== "assistant" || !tracker.active) return;
		tracker.closeThinking(Date.now());
		if (tracker.active.activity.kind === "writing") tracker.active.activity = { kind: "idle" };
	});

	pi.on("tool_execution_start", async (event) => {
		tracker.toolStarted(event.toolName, describeToolCall(event.toolName, event.args));
		repaint();
	});

	pi.on("tool_execution_end", async (event) => {
		tracker.toolEnded(event.isError, event.durationMs);
		repaint();
	});

	pi.on("agent_settled", async (event, ctx) => {
		const stats = tracker.settle(event.aborted, Date.now());
		stopTicker();
		if (stats && inTui(ctx)) {
			pi.appendEntry<SummaryEntryData>(SUMMARY_ENTRY, { ...stats, byName: { ...stats.byName } });
		}
		repaint();
	});

	pi.registerToolRenderer(
		createCollapseToolRenderer(() => {
			if (!ui) return;
			ui.setToolsExpanded(!ui.getToolsExpanded());
		}),
	);

	pi.registerEntryRenderer<RunEntryData>(RUN_ENTRY, (entry, options, theme) => {
		const runId = entry.data?.runId;
		const live = tracker.active;
		const known = runId !== undefined && (live?.stats.runId === runId || tracker.finished.has(runId));
		// Unknown runs (an entry without stats) render nothing at all, not even spacing.
		if (!runId || !known) return undefined;
		return new RunLine((width) => {
			const current = tracker.active;
			if (current && current.stats.runId === runId) {
				return liveLines(current, tracker.thinkingElapsed(Date.now()), options, theme, Date.now(), width);
			}
			return finalLines(tracker.finished.get(runId), options, theme, width);
		});
	});

	pi.registerEntryRenderer<SummaryEntryData>(SUMMARY_ENTRY, () => undefined);

	pi.registerCommand("collapse", {
		description: "Review help for collapsed thinking and steps. `keys` records raw key sequences",
		handler: async (args, ctx) => {
			if (args.trim() === "keys") {
				if (ctx.mode === "tui") recordKeys(ctx);
				else ctx.ui.notify("collapse keys works only in the interactive mode", "warning");
				return;
			}
			ctx.ui.notify("Thinking: ctrl+t shows or hides blocks · Steps: ctrl+o expands or collapses tool rows", "info");
		},
	});
}

/** Tool counts and wall time of a run whose summary entry is missing. */
function reconstruct(entries: SessionEntry[], index: number, runId: string): SummaryEntryData {
	const first = entries[index];
	const stats = createRunStats(runId, (first && Date.parse(first.timestamp)) || Date.now());
	stats.thinkingMs = -1;
	let last = stats.startedAt;
	for (let i = index + 1; i < entries.length; i++) {
		const entry = entries[i];
		if (entry === undefined) continue;
		if (entry.type === "custom" && entry.customType === RUN_ENTRY) break;
		if (entry.type !== "message") continue;
		const message = entry.message;
		if (message.role === "user") break;
		last = Date.parse(entry.timestamp) || last;
		if (message.role === "toolResult") {
			stats.tools++;
			stats.byName[message.toolName] = (stats.byName[message.toolName] ?? 0) + 1;
			if (message.isError) stats.toolErrors++;
		} else if (message.role === "assistant") {
			stats.turns++;
		}
	}
	stats.endedAt = last;
	return stats;
}
