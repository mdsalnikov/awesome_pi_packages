/**
 * The four tools the model uses to delegate: launch, send, wait, stop.
 *
 * All of them speak in run ids (`scout-1`) and return the same shape in `details`: snapshots of the
 * runs they touched, which the tool rows render.
 */
import type { ExtensionAPI, ExtensionToolContext, Theme, ToolRenderContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { resolve } from "node:path";
import { type AgentDef, findAgent, formatRoster } from "./agents.ts";
import { type LaunchSpec, RESULT_MAX_CHARS, type RunRegistry, type RunSnapshot, type WaitResult } from "./runs.ts";
import { clip, firstLine, formatDuration, formatUsage, toPiUsage, type UsageTotals } from "./format.ts";

export const TOOL_LAUNCH = "subagent";
export const TOOL_SEND = "subagent_send";
export const TOOL_WAIT = "subagent_wait";
export const TOOL_STOP = "subagent_stop";
/** Tool names this package registers; children never inherit them. */
export const OWN_TOOLS = [TOOL_LAUNCH, TOOL_SEND, TOOL_WAIT, TOOL_STOP];
/** Added to a wait that the user's send-now key cut short, so the model answers first and waits again after. */
export const INTERRUPTED_NOTE =
	"Interrupted: the user sent a message right away, and it arrives together with this result. Answer it first. The subagents above are still running in the background: call subagent_wait to keep waiting, or end your turn and their results will arrive when they finish.";

export interface Defaults {
	/** `provider/id` of the parent's model. */
	model?: string;
	thinking?: string;
	tools?: string[];
}

export interface ToolDeps {
	registry: RunRegistry;
	/** Agents visible from a session context (project agents only when it is trusted). */
	agents: (ctx: { cwd: string; isProjectTrusted(): boolean }) => AgentDef[];
	/** The parent's model, thinking level and tools, for children to inherit. */
	defaults: (ctx: { model?: { provider: string; id: string }; thinkingLevel?: string }) => Defaults;
}

export interface SubagentDetails {
	runs: RunSnapshot[];
	note?: string;
}

const RunId = Type.String({ description: 'Run id returned by a launch, e.g. "scout-1"' });
const RunIds = Type.Array(RunId, { description: "Run ids; list several to broadcast the message" });

const LaunchParams = Type.Object({
	agent: Type.String({ description: "Name of the agent to run (see the list in the tool description)" }),
	task: Type.String({
		description:
			"The whole task for the subagent. It does not see this conversation: include the files, paths, constraints and the output format it needs",
	}),
	wait: Type.Optional(
		Type.Boolean({
			default: true,
			description:
				"true (default): block until the subagent finishes and return its result; if the user sends a message right away the wait returns early and the subagent continues in the background. false: start it in the background and return the run id; its result arrives when it finishes, or collect it with subagent_wait",
		}),
	),
	cwd: Type.Optional(Type.String({ description: "Working directory for the subagent (default: current)" })),
	model: Type.Optional(Type.String({ description: "provider/id; default: the agent's model, else the current model" })),
});

const SendParams = Type.Object({
	runIds: RunIds,
	message: Type.String({ description: "What to tell the subagent" }),
	mode: Type.Optional(
		Type.Union([Type.Literal("steer"), Type.Literal("followUp")], {
			default: "steer",
			description:
				"steer (default): delivered after the subagent's current tool batch, before its next step — to change course. followUp: delivered when it finishes its current task — to add work. A finished subagent is resumed with the message either way",
		}),
	),
});

const WaitParams = Type.Object({
	runIds: Type.Optional(RunIds),
	timeoutMs: Type.Optional(
		Type.Integer({
			description:
				"Give up waiting after this long and return the current state instead (0: return the state at once). Default: wait for completion. A message the user sends right away cuts the wait short at any time",
		}),
	),
});

const StopParams = Type.Object({ runIds: RunIds });

// --- result formatting ----------------------------------------------------------------------

export function glyph(status: RunSnapshot["status"], theme: Theme): string {
	switch (status) {
		case "done":
			return theme.fg("success", "✓");
		case "failed":
			return theme.fg("error", "✗");
		case "aborted":
			return theme.fg("warning", "⚠");
		case "queued":
			return theme.fg("dim", "○");
		default:
			return theme.fg("accent", "●");
	}
}

function plainGlyph(status: RunSnapshot["status"]): string {
	return { done: "✓", failed: "✗", aborted: "⚠", queued: "○" }[status] ?? "●";
}

function toolsPart(snapshot: RunSnapshot): string {
	if (snapshot.tools === 0) return "";
	return `${snapshot.tools} ${snapshot.tools === 1 ? "tool" : "tools"}${snapshot.toolErrors ? ` (${snapshot.toolErrors} failed)` : ""}`;
}

function steeredNote(snapshot: RunSnapshot): string {
	if (snapshot.steeredByUser.length === 0) return "";
	const last = snapshot.steeredByUser[snapshot.steeredByUser.length - 1];
	return `Note: the user steered ${snapshot.runId} from the panel: "${clip(last, 300)}"${snapshot.steeredByUser.length > 1 ? ` (and ${snapshot.steeredByUser.length - 1} more message${snapshot.steeredByUser.length > 2 ? "s" : ""})` : ""}`;
}

function partialOutput(snapshot: RunSnapshot): string {
	return snapshot.text?.trim() ? `Partial output:\n${snapshot.text}` : "(no output)";
}

/** A finished run as the model reads it: status line, then the result text. */
function finishedText(snapshot: RunSnapshot): string {
	const head = `${plainGlyph(snapshot.status)} ${snapshot.runId}: `;
	const duration = `in ${formatDuration(snapshot.elapsedMs)}`;
	const stats = [toolsPart(snapshot), formatUsage(snapshot.usage)].filter(Boolean).join(" · ");
	const tail = stats ? ` · ${stats}` : "";
	switch (snapshot.status) {
		case "done":
			return `${head}completed ${duration}${tail}\n${snapshot.text?.trim() || "(no output)"}`;
		case "failed":
			return `${head}failed after ${formatDuration(snapshot.elapsedMs)}${tail}${snapshot.error ? ` — ${snapshot.error}` : ""}\n${partialOutput(snapshot)}`;
		default:
			return `${head}stopped after ${formatDuration(snapshot.elapsedMs)}${tail}\n${partialOutput(snapshot)}`;
	}
}

function runningText(snapshot: RunSnapshot): string {
	const last = snapshot.text ? `\nLast message: "${clip(snapshot.text.trim(), 300)}"` : "";
	const queued = snapshot.queued ? ` · ${snapshot.queued} message${snapshot.queued > 1 ? "s" : ""} queued` : "";
	return `● ${snapshot.runId}: still running (${formatDuration(snapshot.elapsedMs)}), now ${snapshot.activity}${queued}${last}`;
}

function withNotes(snapshot: RunSnapshot, text: string): string {
	const note = steeredNote(snapshot);
	return note ? `${text}\n${note}` : text;
}

function snapshotsText(snapshots: RunSnapshot[], note?: string): string {
	const running = snapshots.filter((s) => s.active).length;
	const hints =
		running > 0
			? ` (${running} still running: call subagent_wait again to keep waiting, subagent_send to correct, subagent_stop to stop)`
			: "";
	const lines = snapshots.map((s) => (s.active ? runningText(s) : withNotes(s, finishedText(s))));
	return `${lines.join("\n\n")}${hints}${note ? `\n${note}` : ""}`;
}

function clipResult(text: string): string {
	if (text.length <= RESULT_MAX_CHARS) return text;
	return `${text.slice(0, RESULT_MAX_CHARS)}\n\n[truncated: ${text.length - RESULT_MAX_CHARS} characters omitted; the full text is in the /agents panel]`;
}

function textResult(text: string, runs: RunSnapshot[], isError = false, note?: string) {
	return {
		content: [{ type: "text" as const, text: isError ? text : clipResult(text) }],
		details: { runs, note } satisfies SubagentDetails,
		isError,
	};
}

function errorResult(text: string, runs: RunSnapshot[] = [], note?: string) {
	return textResult(text, runs, true, note);
}

/** Attaches the usage to a tool result when there is any (zero usage is not worth a record). */
function withUsage<T extends object>(result: T, total: UsageTotals) {
	return total.totalTokens > 0 || total.cost > 0 ? { ...result, usage: toPiUsage(total) } : result;
}

/** Finished background runs whose result the model just got through a tool: delivered, not repeated at the next turn. */
function delivered(registry: RunRegistry, snapshots: RunSnapshot[]): void {
	for (const snapshot of snapshots) if (!snapshot.active && snapshot.background) registry.markDelivered(snapshot.runId);
}

// --- execute helpers ---------------------------------------------------------------------------

/** Waits and keeps the tool row informed once a second while it does. */
async function waitWithUpdates(
	registry: RunRegistry,
	runIds: string[] | undefined,
	timeoutMs: number | undefined,
	signal: AbortSignal | undefined,
	onUpdate: ((result: unknown) => void) | undefined,
): Promise<WaitResult> {
	let finished = false;
	const tick = () => {
		if (finished || !onUpdate) return;
		const runs = (runIds ?? registry.active().map((run) => run.runId))
			.map((id) => registry.get(id))
			.filter((r) => r !== undefined)
			.map((run) => registry.snapshot(run));
		const done = runs.filter((run) => !run.active).length;
		onUpdate({
			content: [{ type: "text", text: `waiting: ${done}/${runs.length} done${runs.filter((r) => r.active).map((r) => `\n● ${r.runId}: ${r.activity}`).join("")}` }],
			details: { runs } satisfies SubagentDetails,
		});
	};
	const timer = setInterval(tick, 1000);
	tick();
	try {
		return await registry.wait(runIds, timeoutMs, signal);
	} finally {
		finished = true;
		clearInterval(timer);
	}
}

function toSnapshots(registry: RunRegistry, ids: string[]): RunSnapshot[] {
	return ids.map((id) => registry.get(id)).filter((r) => r !== undefined).map((run) => registry.snapshot(run));
}

// --- registration ---------------------------------------------------------------------------

export function registerTools(pi: ExtensionAPI, deps: ToolDeps): void {
	const { registry } = deps;

	const roster = () => formatRoster(deps.agents({ cwd: process.cwd(), isProjectTrusted: () => false }));

	pi.registerTool({
		name: TOOL_LAUNCH,
		label: "Subagent",
		description: [
			"Run a subagent: a separate pi process with its own context window that works on one self-contained task and returns its final message.",
			"Use it for atomic tasks instead of doing them yourself — research, review, implementing a module — especially several independent tasks at once: calls in one message run in parallel, as many as you need, several of the same agent too.",
			`Agents: ${roster()}`,
		].join("\n"),
		promptSnippet: "Delegate a self-contained task to a subagent (its own context); several calls in one message run in parallel",
		promptGuidelines: [
			"Use subagent for atomic, self-contained tasks (lookups, research, review, implementing a module) instead of doing them yourself: the subagent has its own context window and returns only the result. Several calls in one message run in parallel with no cap; run several of the same agent for independent tasks.",
			"The subagent does not see this conversation: give it everything in `task` — files and paths, constraints, the output format you want.",
			"For long tasks launch with wait:false and end your turn: the user stays free to talk to you, and when a background subagent finishes while you are idle its result arrives as a message that starts a new turn. Check with subagent_wait (timeoutMs), correct course with subagent_send, and collect results with subagent_wait before your final answer if you are still working.",
			"A blocking subagent call returns early when the user sends a message right away: answer it, then call subagent_wait to keep waiting or end your turn. Messages the user merely queues arrive after the wait, as usual.",
			"Summarize a subagent's result for the user rather than repeating it; the user can read the full transcript in the /agents panel.",
		],
		parameters: LaunchParams,

		async execute(_toolCallId, params, signal, onUpdate, ctx: ExtensionToolContext) {
			const agents = deps.agents(ctx);
			const agent = findAgent(agents, params.agent);
			if (!agent) {
				return errorResult(`Unknown agent "${params.agent}". Available agents:\n${formatRoster(agents, 40)}`);
			}
			const task = params.task?.trim();
			if (!task) return errorResult("task is required");
			const cwd = resolve(ctx.cwd, params.cwd ?? ".");
			const wait = params.wait ?? true;
			const defaults = deps.defaults(ctx);
			const spec: LaunchSpec = {
				agent,
				task,
				cwd,
				model: params.model ?? agent.model ?? defaults.model,
				thinking: defaults.thinking,
				tools: agent.tools ?? defaults.tools,
				source: "agent",
				background: !wait,
			};
			let run;
			try {
				run = await registry.launch(spec);
			} catch (error) {
				return errorResult(`Failed to start ${agent.name}: ${error instanceof Error ? error.message : String(error)}`);
			}
			if (!wait) {
				const snapshot = registry.snapshot(run);
				return textResult(
					`${snapshot.active ? "●" : plainGlyph(snapshot.status)} ${run.runId} (${agent.name}) ${
						snapshot.active ? "started in the background" : `${snapshot.status}: ${snapshot.error ?? "it did not start"}`
					}. It keeps running while you work: check with subagent_wait (timeoutMs), correct with subagent_send, stop with subagent_stop.`,
					[snapshot],
					!snapshot.active && snapshot.status === "failed",
				);
			}
			const { snapshots, interrupted } = await waitWithUpdates(registry, [run.runId], undefined, signal, onUpdate);
			if (signal?.aborted && snapshots.some((s) => s.active)) {
				const stopped = await registry.stop([run.runId]);
				return withUsage(textResult(snapshotsText(stopped), stopped), registry.claimUsage(stopped));
			}
			// Cut short by a user message: the run goes on in the background and reports back like one.
			const running = snapshots.some((s) => s.active);
			if (running) {
				registry.toBackground(run.runId);
				for (const s of snapshots) if (s.active) s.background = true;
			}
			const note = running ? INTERRUPTED_NOTE : undefined;
			const failed = snapshots.some((s) => s.status === "failed");
			return withUsage(textResult(snapshotsText(snapshots, note), snapshots, failed, note), registry.claimUsage(snapshots));
		},

		renderCall(args, theme) {
			const task = clip(firstLine(args.task ?? "", 60), 60);
			return new Text(
				`${theme.fg("toolTitle", theme.bold("subagent "))}${theme.fg("accent", args.agent ?? "?")} ${theme.fg("dim", `· "${task}"`)}${args.wait === false ? theme.fg("muted", " · background") : ""}`,
				0,
				0,
			);
		},
		renderResult: renderSnapshots,
	});

	pi.registerTool({
		name: TOOL_SEND,
		label: "Subagent send",
		description: [
			"Send a message to a subagent while it is running: steer it onto another course, or queue a follow-up for when it finishes its current task.",
			"A finished subagent is resumed with the message, keeping everything it learned. Returns what each subagent is doing right now.",
		].join(" "),
		promptSnippet: "Message a running subagent (steer or follow-up); resumes a finished one",
		promptGuidelines: ["Use subagent_send when a subagent is going the wrong way or needs more information; its result tells you what it is doing right now."],
		parameters: SendParams,

		async execute(_toolCallId, params) {
			const mode = params.mode ?? "steer";
			const results = await registry.send(params.runIds, params.message, mode, "agent");
			const lines: string[] = [];
			let isError = false;
			for (const result of results) {
				const s = result.snapshot;
				switch (result.delivery) {
					case "steer":
						lines.push(`→ ${s.runId}: steer queued, delivered after its current tool batch. Now: ${s.activity}`);
						break;
					case "followUp":
						lines.push(`→ ${s.runId}: follow-up queued, delivered when it finishes its current task. Now: ${s.activity}`);
						break;
					case "resumed":
						lines.push(`→ ${s.runId}: it had finished; resumed its session with your message. Now: ${s.activity}`);
						break;
					case "queued":
						lines.push(`→ ${s.runId}: queued (the subagent has not started yet). Now: ${s.activity}`);
						break;
					case "error":
						isError = true;
						lines.push(`✗ ${s.runId}: ${result.error ?? s.error ?? "failed"}${s.error?.includes("unknown") ? ` Known run ids: ${registry.knownIds()}` : ""}`);
						break;
				}
				if (s.error && result.delivery !== "error") lines.push(`   warning: ${s.error}`);
			}
			const runs = results.map((r) => r.snapshot);
			return isError ? errorResult(lines.join("\n"), runs) : textResult(lines.join("\n"), runs);
		},

		renderCall(args, theme) {
			const message = clip(firstLine(args.message ?? "", 50), 50);
			return new Text(
				`${theme.fg("toolTitle", theme.bold("subagent_send "))}${theme.fg("accent", (args.runIds ?? []).join(", "))} ${theme.fg("muted", `· ${args.mode ?? "steer"}: `)}${theme.fg("dim", `"${message}"`)}`,
				0,
				0,
			);
		},
		renderResult: renderSnapshots,
	});

	pi.registerTool({
		name: TOOL_WAIT,
		label: "Subagent wait",
		description:
			"Wait for subagents to finish and return their results. With timeoutMs it returns the current state instead when the time is up (0: at once), which tells you what each one is doing right now. A message the user sends right away cuts the wait short; the subagents keep running.",
		promptSnippet: "Collect the results of background subagents, or check what they are doing",
		promptGuidelines: [
			"Call subagent_wait for every background subagent before your final answer if you are still working; its result is the only way their work reaches you in that turn. Results that arrive while you are idle reach you on their own.",
		],
		parameters: WaitParams,

		async execute(_toolCallId, params, signal, onUpdate) {
			const ids = params.runIds?.length ? params.runIds : undefined;
			if (ids && ids.some((id) => !registry.get(id) && !registry.entry(id))) {
				return errorResult(`Unknown run id. Known run ids: ${registry.knownIds()}`);
			}
			const { snapshots, interrupted } = await waitWithUpdates(registry, ids, params.timeoutMs, signal, onUpdate);
			const note = interrupted && snapshots.some((s) => s.active) ? INTERRUPTED_NOTE : undefined;
			delivered(registry, snapshots);
			return withUsage(textResult(snapshotsText(snapshots, note), snapshots, false, note), registry.claimUsage(snapshots));
		},

		renderCall(args, theme) {
			const ids = args.runIds?.length ? args.runIds.join(", ") : "all";
			return new Text(
				`${theme.fg("toolTitle", theme.bold("subagent_wait "))}${theme.fg("accent", ids)}${args.timeoutMs ? theme.fg("muted", ` · up to ${formatDuration(args.timeoutMs)}`) : ""}`,
				0,
				0,
			);
		},
		renderResult: renderSnapshots,
	});

	pi.registerTool({
		name: TOOL_STOP,
		label: "Subagent stop",
		description: "Stop running subagents. Returns the partial output each one produced before it stopped.",
		promptSnippet: "Stop a running subagent; returns its partial output",
		parameters: StopParams,

		async execute(_toolCallId, params) {
			const snapshots = await registry.stop(params.runIds);
			if (snapshots.every((s) => s.error?.startsWith("unknown"))) {
				return errorResult(`Unknown run id. Known run ids: ${registry.knownIds()}`);
			}
			delivered(registry, snapshots);
			return textResult(snapshotsText(snapshots), snapshots);
		},

		renderCall(args, theme) {
			return new Text(`${theme.fg("toolTitle", theme.bold("subagent_stop "))}${theme.fg("accent", (args.runIds ?? []).join(", "))}`, 0, 0);
		},
		renderResult: renderSnapshots,
	});
}

// --- tool rows ------------------------------------------------------------------------------------

function statusWord(snapshot: RunSnapshot): string {
	if (snapshot.active) return snapshot.activity;
	switch (snapshot.status) {
		case "done":
			return `done ${formatDuration(snapshot.elapsedMs)}`;
		case "failed":
			return `failed ${formatDuration(snapshot.elapsedMs)}${snapshot.error ? `: ${clip(snapshot.error, 80)}` : ""}`;
		case "aborted":
			return `stopped ${formatDuration(snapshot.elapsedMs)}`;
		default:
			return snapshot.status;
	}
}

function renderSnapshots(result: { content: Array<{ type: string; text?: string }>; details?: unknown }, options: { expanded: boolean; isPartial?: boolean }, theme: Theme, _context: ToolRenderContext) {
	const details = result.details as SubagentDetails | undefined;
	if (!details) {
		return new Text(result.content[0]?.type === "text" ? result.content[0].text ?? "" : "", 0, 0);
	}
	const lines: string[] = [];
	for (const snapshot of details.runs) {
		const stats = [snapshot.tools ? `${snapshot.tools} tools` : "", formatUsage(snapshot.usage)].filter(Boolean).join(" · ");
		lines.push(
			`${glyph(snapshot.status, theme)} ${theme.fg("accent", snapshot.runId)} ${theme.fg("muted", `· ${statusWord(snapshot)}${stats ? ` · ${stats}` : ""}`)}`,
		);
		if (!snapshot.active && snapshot.text?.trim()) {
			const text = options.expanded ? clip(snapshot.text, 20_000) : clip(snapshot.text, 600);
			const shown = options.expanded ? text : text.split("\n").slice(0, 3).join("\n");
			lines.push(...shown.split("\n").map((line) => `  ${theme.fg("toolOutput", line)}`));
			if (!options.expanded && snapshot.text.length > 600) lines.push(theme.fg("dim", "  …"));
		} else if (snapshot.active && options.isPartial) {
			lines.push(theme.fg("dim", `  ${snapshot.activity}`));
		}
	}
	if (details.note) lines.push(theme.fg("dim", details.note));
	return new Text(lines.join("\n"), 0, 0);
}
