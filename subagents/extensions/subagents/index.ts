/**
 * subagents — delegate atomic tasks to child pi processes and watch them the way Antigravity and
 * Claude Code show their agents.
 *
 *   subagent        launch a child (blocking, or in the background with wait: false)
 *   subagent_send   message a running child, or resume a finished one
 *   subagent_wait   collect results, or see what each child is doing
 *   subagent_stop   stop a child
 *
 * The dock under the prompt lists the runs, one line each, four at a time (dock.ts): ↓ from the
 * prompt enters it, enter opens the panel on a run. ctrl+shift+a or /agents opens the panel too:
 * running and finished runs, available agents, the live transcript of any run, steering by hand
 * and launching by hand.
 *
 * Children are `pi --mode rpc` processes; they load with PI_SUBAGENTS_DEPTH=1 and register nothing
 * from this package (see MAX_DEPTH).
 *
 * The parent is never stuck behind a running child for good: the user's send-now key cuts every
 * blocking wait short (the child goes on in the background), and a background result that arrives
 * while the parent is idle starts a turn with it. As many children run at once as the model launches.
 */
import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	ExtensionUIContext,
	KeybindingsManager,
	MessageRenderer,
	Theme,
} from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { type EditorTheme, type KeyId, type TUI, Text } from "@earendil-works/pi-tui";
import { join } from "node:path";
import { discoverAgents, findAgent, formatRoster, type AgentDef } from "./agents.ts";
import { formatDuration, toPiUsage } from "./format.ts";
import { openPanel, RESULT_MESSAGE, type PanelDeps } from "./panel.ts";
import { getPiInvocation } from "./runner.ts";
import { DELIVERED_ENTRY, type LaunchSpec, RunRegistry, RUN_ENTRY, type RunEntryData } from "./runs.ts";
import { registerTools, type Defaults, OWN_TOOLS } from "./tools.ts";
import { AgentsDock, DockState, DOCK_KEY, DockEditor, dockRows } from "./dock.ts";

/** Children run with this depth; at MAX_DEPTH the package registers nothing. */
const DEPTH_ENV = "PI_SUBAGENTS_DEPTH";
const MAX_DEPTH = 1;
/** A finished child stays alive this long, so a follow-up continues it without a restart. */
const KEEP_ALIVE_MS = 5 * 60_000;
/** Background results that arrive while the parent is idle wait this long for neighbours, then wake it. */
const WAKE_DELAY_MS = 1500;
/**
 * Send now: what is typed goes out at once, and so does the queue behind a blocking subagent wait.
 *
 * `ctrl+shift+m` (message), like the panel's ctrl+shift+a. Not `ctrl+m`: pi reads a raw Enter as
 * ctrl+m in every terminal mode (it is the same byte in legacy ones), so a ctrl+m shortcut would
 * swallow every Enter. In a terminal without the Kitty or modifyOtherKeys protocol ctrl+shift+m
 * degrades to a plain Enter, which is harmless; PI_SUBAGENTS_SEND_NOW_KEY sets another key.
 */
const SEND_NOW_KEY_ENV = "PI_SUBAGENTS_SEND_NOW_KEY";
const SEND_NOW_KEY_DEFAULT = "ctrl+shift+m";
const SHORTCUT = "ctrl+shift+a";
const PANEL_COMMAND = "agents";
const RESULTS_MESSAGE = "subagents/results";

export default function subagents(pi: ExtensionAPI) {
	const depth = Number(process.env[DEPTH_ENV] ?? 0);
	if (depth >= MAX_DEPTH) return;
	/** Children started at once; 0 is unlimited. `PI_SUBAGENTS_MAX_CONCURRENT` caps them, the rest queue. */
	const maxConcurrent = Math.max(0, Number(process.env.PI_SUBAGENTS_MAX_CONCURRENT ?? 0) || 0);
	const sendNowKey = process.env[SEND_NOW_KEY_ENV]?.trim() || SEND_NOW_KEY_DEFAULT;

	let ui: ExtensionUIContext | undefined;
	let sessionCtx: ExtensionContext | undefined;
	let widgetSet = false;
	let panelBusy = false;
	let wakeTimer: ReturnType<typeof setTimeout> | undefined;
	/** The dock under the prompt; its selection is shared with the editor that hands ↓ to it. */
	const dock = new DockState();
	let dockTui: TUI | undefined;

	const agentsFor = (ctx: { cwd: string; isProjectTrusted(): boolean }) => discoverAgents(ctx.cwd, { project: ctx.isProjectTrusted() });

	const defaults = (ctx: { model?: { provider: string; id: string }; thinkingLevel?: string }): Defaults => ({
		model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
		thinking: ctx.thinkingLevel,
		tools: pi.getActiveTools().filter((name) => !OWN_TOOLS.includes(name)),
	});

	const specFor = (entry: RunEntryData): LaunchSpec | undefined => {
		const agent = findAgent(agentsFor(sessionCtx ?? { cwd: entry.cwd, isProjectTrusted: () => false }), entry.agent);
		if (!agent) return undefined;
		const parent = defaults(sessionCtx ?? {});
		return {
			agent,
			task: entry.task,
			cwd: entry.cwd,
			model: entry.model,
			thinking: parent.thinking,
			tools: agent.tools ?? parent.tools,
			source: entry.source,
			background: entry.background,
		};
	};

	const registry = new RunRegistry({
		invocation: getPiInvocation(),
		sessionDir: join(getSessionsRoot(), "subagents"),
		depth,
		maxConcurrent,
		keepAliveMs: KEEP_ALIVE_MS,
		onFinished: (_run, entry) => {
			pi.appendEntry<RunEntryData>(RUN_ENTRY, entry);
			// Background and manual runs finish outside any tool's view, so their usage is recorded
			// here; blocking runs report theirs through the tool result. Each token once (claimUsage).
			if (entry.source === "user" || entry.background) recordUsage(entry);
			if (entry.background && entry.source === "agent") scheduleWake();
		},
		onDelivered: (runId, segment) => pi.appendEntry(DELIVERED_ENTRY, { runId, segment }),
		rebuildSpec: specFor,
	});

	const recordUsage = (entry: RunEntryData) => {
		const usage = registry.claimUsage([entry]);
		if (usage.totalTokens === 0 && usage.cost === 0) return;
		pi.appendUsage({
			kind: "subagent",
			provider: "",
			model: entry.model ?? entry.agent,
			usage: toPiUsage(usage),
			note: `${entry.runId}${entry.segment > 1 ? ` (message ${entry.segment})` : ""}`,
		});
	};

	// --- results reaching the model -------------------------------------------------------------

	/** Delivers background results to the model: marks them and shapes them as the message it reads. */
	const deliver = (entries: RunEntryData[]) => {
		for (const entry of entries) registry.markDelivered(entry.runId);
		return {
			message: {
				customType: RESULTS_MESSAGE,
				content: deliveryText(entries),
				display: true,
				details: { runs: entries.map((entry) => ({ runId: entry.runId, status: entry.status })) },
			},
		};
	};

	/**
	 * A background run finished while the parent was free: its result starts a turn, so the model
	 * can end its turn after a launch instead of waiting, and the user can talk to it meanwhile.
	 * Results finishing close together share one turn.
	 */
	const wake = () => {
		wakeTimer = undefined;
		if (!sessionCtx?.hasUI || !sessionCtx.isIdle()) return;
		const pending = registry.pendingDeliveries();
		if (pending.length === 0) return;
		pi.sendMessage(deliver(pending).message, { triggerTurn: true, deliverAs: "followUp" });
	};
	const scheduleWake = () => {
		if (wakeTimer) return;
		wakeTimer = setTimeout(wake, WAKE_DELAY_MS);
	};

	// --- UI ------------------------------------------------------------------------------------

	/** The dock under the prompt, always in place: it renders nothing while there is nothing to list. */
	const syncWidget = () => {
		if (!ui || widgetSet) return;
		widgetSet = true;
		ui.setWidget(
			DOCK_KEY,
			(tui, theme) => {
				dockTui = tui;
				return new AgentsDock(registry, dock, theme, tui, (runId) => void openPanelFor(runId), `↓ agents · ${sendNowKey} send now`);
			},
			{ placement: "belowEditor" },
		);
	};
	const requestDockRender = () => dockTui?.requestRender();

	/** The prompt editor that hands ↓ to the dock. Set once per runtime; see dock.ts. */
	const dockEditorFactory = (tui: TUI, theme: EditorTheme, keybindings: KeybindingsManager) =>
		new DockEditor(tui, theme, keybindings, { state: dock, rows: () => dockRows(registry), open: (runId) => void openPanelFor(runId) });
	const installDockEditor = (ctx: ExtensionContext) => {
		if (ctx.mode !== "tui" || ctx.ui.getEditorComponent() === dockEditorFactory) return;
		ctx.ui.setEditorComponent(dockEditorFactory);
	};

	const panelDeps: PanelDeps = {
		registry,
		agents: () => agentsFor(sessionCtx ?? { cwd: process.cwd(), isProjectTrusted: () => false }),
		launch: async (agent: AgentDef, task: string) => {
			const ctx = sessionCtx ?? { cwd: process.cwd(), isProjectTrusted: () => false };
			return registry.launch({
				agent,
				task,
				cwd: ctx.cwd,
				model: agent.model ?? defaults(sessionCtx ?? {}).model,
				thinking: defaults(sessionCtx ?? {}).thinking,
				tools: agent.tools ?? defaults(sessionCtx ?? {}).tools,
				source: "user",
				background: true,
			});
		},
		sendResult: (snapshot) => {
			const head = `Result of subagent ${snapshot.runId} (${snapshot.agent}, ${snapshot.status}${snapshot.error ? `: ${snapshot.error}` : ""}):`;
			pi.sendMessage(
				{ customType: RESULT_MESSAGE, content: `${head}\n\n${snapshot.text?.trim() || "(no output)"}`, display: true, details: { runId: snapshot.runId } },
				{ triggerTurn: true, deliverAs: "followUp" },
			);
		},
		notify: (message, type) => ui?.notify(message, type),
	};

	const openPanelFor = async (runId?: string) => {
		if (!ui || panelBusy) return;
		panelBusy = true;
		try {
			await openPanel(panelDeps, ui, runId);
		} finally {
			panelBusy = false;
		}
	};

	pi.registerShortcut(SHORTCUT, {
		description: "Open the agents panel",
		handler: async (ctx) => {
			if (ctx.mode !== "tui") return;
			sessionCtx = ctx;
			ui = ctx.ui;
			await openPanelFor();
		},
	});

	/**
	 * Send now. Enter keeps a message in the queue, as in pi: it reaches the model once the current
	 * tool batch ends. Our waits are the long ones in that batch, so this key ends them, and the
	 * typed and queued messages go out at once while the children run on in the background.
	 */
	const sendNow = async (ctx: ExtensionContext) => {
		sessionCtx = ctx;
		const text = ctx.mode === "tui" ? ctx.ui.getEditorText().trim() : "";
		if (text) {
			ctx.ui.setEditorText("");
			try {
				await pi.sendUserMessage(text, ctx.isIdle() ? undefined : { deliverAs: "steer" });
			} catch (error) {
				// Compaction, a missing model: keep what the user typed and say why it did not go.
				ctx.ui.setEditorText(text);
				ctx.ui.notify(`Not sent: ${error instanceof Error ? error.message : String(error)}`, "error");
				return;
			}
		} else if (!ctx.hasPendingMessages()) {
			ctx.ui.notify("Nothing to send: nothing typed and nothing queued", "info");
			return;
		}
		if (registry.interruptWaits("the user sent a message right away") === 0 && !ctx.isIdle()) {
			ctx.ui.notify("Queued: the agent is not waiting on subagents; the message arrives after its current step", "info");
		}
	};
	pi.registerShortcut(sendNowKey as KeyId, {
		description: "Send now: deliver the typed or queued message to the agent at once, cutting short its wait for subagents",
		handler: sendNow,
	});

	pi.registerCommand(PANEL_COMMAND, {
		description: "Open the agents panel: running and finished subagents, available agents",
		handler: async (args: string, ctx: ExtensionCommandContext) => {
			if (ctx.mode !== "tui") {
				ctx.ui.notify(`${PANEL_COMMAND} works only in the interactive mode`, "warning");
				return;
			}
			sessionCtx = ctx;
			ui = ctx.ui;
			const runId = args.trim();
			await openPanelFor(runId && registry.get(runId) ? runId : undefined);
		},
	});

	const renderResults: MessageRenderer<{ runs?: Array<{ runId: string; status: string }> }> = (message, options, theme) => {
		const text = typeof message.content === "string" ? message.content : "";
		const lines = text.split("\n");
		const shown = options.expanded ? lines : lines.slice(0, 6);
		const body = shown.map((line, index) => (index === 0 ? theme.fg("accent", line) : theme.fg("muted", line)));
		if (!options.expanded && lines.length > shown.length) body.push(theme.fg("dim", `… ${lines.length - shown.length} more lines (${options.keyHint("app.tools.expand", "to expand")})`));
		return new Text(body.join("\n"), options.outputPad, 0);
	};
	pi.registerMessageRenderer(RESULTS_MESSAGE, renderResults);
	pi.registerMessageRenderer(RESULT_MESSAGE, renderResults);

	// --- events --------------------------------------------------------------------------------

	/** Finished runs and undelivered results from the active branch. */
	const restore = (ctx: ExtensionContext) => {
		const entries: RunEntryData[] = [];
		const undelivered = new Map<string, number>();
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type !== "custom") continue;
			if (entry.customType === RUN_ENTRY) {
				const data = entry.data as RunEntryData;
				if (!data?.runId) continue;
				entries.push(data);
				if (data.background && data.source === "agent") undelivered.set(data.runId, data.segment);
			} else if (entry.customType === DELIVERED_ENTRY) {
				const runId = (entry.data as { runId?: string } | undefined)?.runId;
				if (runId) undelivered.delete(runId);
			}
		}
		registry.restore(entries, [...undelivered.keys()]);
	};

	pi.on("session_start", async (_event, ctx) => {
		sessionCtx = ctx;
		ui = ctx.mode === "tui" ? ctx.ui : undefined;
		widgetSet = false;
		dock.blur();
		restore(ctx);
		syncWidget();
		installDockEditor(ctx);
	});

	pi.on("session_tree", async (_event, ctx) => {
		sessionCtx = ctx;
		restore(ctx);
	});

	pi.on("session_shutdown", async () => {
		if (wakeTimer) clearTimeout(wakeTimer);
		wakeTimer = undefined;
		if (ui && widgetSet) ui.setWidget(DOCK_KEY, undefined);
		ui = undefined;
		widgetSet = false;
		dockTui = undefined;
		dock.blur();
		await registry.shutdown();
	});

	pi.on("before_agent_start", async (event, ctx) => {
		event.systemPromptOptions.sections = {
			...event.systemPromptOptions.sections,
			subagents: guidance(agentsFor(ctx), SHORTCUT),
		};
		if (event.messageType !== "user") return;
		const pending = registry.pendingDeliveries();
		if (pending.length === 0) return;
		return deliver(pending);
	});

	registry.onChange(() => {
		syncWidget();
		requestDockRender();
	});

	// --- tools ---------------------------------------------------------------------------------

	registerTools(pi, { registry, agents: agentsFor, defaults });
}

function getSessionsRoot(): string {
	return join(getAgentDir(), "sessions");
}

/** The system prompt section that teaches the model to delegate. */
export function guidance(agents: AgentDef[], shortcut: string): string {
	return [
		"You can delegate atomic, self-contained tasks to subagents with the `subagent` tool. A subagent is a separate pi process with its own context window that works on one task and returns only its final message.",
		"",
		"When to delegate — prefer a subagent over doing it yourself:",
		"- An atomic task with a clear deliverable: look something up, investigate how a subsystem works or trace a bug, review a change, implement a module or a fix from a specification.",
		"- Independent tasks: launch several subagents in one message and they run in parallel, as many as needed — several of the same agent too.",
		"- Anything that would fill your context with material you only need a summary of: large reads, long logs, broad searches, mass edits.",
		"",
		"Keep it yourself when it is one quick step, when it needs a back-and-forth with the user, or when the context is already in this conversation.",
		"",
		"How to write a task: the subagent does not see this conversation. Give it everything — files and paths, constraints, the output format you want. State the result you need, not the history that led to it.",
		"",
		"How to run them: `wait: true` (the default) blocks until the result and suits short tasks. Messages the user types meanwhile are queued, as pi does; only when the user sends one right away does the wait return early, and the subagent then continues in the background. For long tasks launch with `wait: false` and end your turn: the user stays free to talk to you while it works, and when it finishes while you are idle its result arrives as a message that starts a new turn. Meanwhile check with subagent_wait (timeoutMs), correct course with subagent_send, stop with subagent_stop, and collect the results with subagent_wait before your final answer if you are still working.",
		"",
		"Report: summarize a subagent's result for the user instead of pasting it. The user can watch and steer every subagent in the /agents panel.",
		"",
		"Available agents:",
		formatRoster(agents, 40),
	].join("\n");
}

function deliveryText(entries: RunEntryData[]): string {
	const parts = entries.map((entry) => {
		const head =
			entry.status === "done"
				? `completed in ${formatDuration(entry.endedAt - entry.startedAt)}`
				: entry.status === "failed"
					? `failed after ${formatDuration(entry.endedAt - entry.startedAt)}${entry.error ? `: ${entry.error}` : ""}`
					: `stopped after ${formatDuration(entry.endedAt - entry.startedAt)}`;
		return `### ${entry.runId} (${entry.agent}) — ${head}\n${entry.finalText?.trim() || "(no output)"}`;
	});
	return `Background subagents finished since your last turn:\n\n${parts.join("\n\n")}`;
}
