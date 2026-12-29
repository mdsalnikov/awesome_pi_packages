/**
 * The run registry: every subagent run of this session, live or finished, and the operations on them
 * (launch, send, wait, stop, resume). Child processes are started through runner.ts; their events
 * are interpreted here into a transcript the widget, the panel and the tool results all read.
 */
import type { AgentDef } from "./agents.ts";
import {
	addUsage,
	clip,
	createUsage,
	describeToolCall,
	formatDuration,
	resultText,
	usageDelta,
	type UsageTotals,
} from "./format.ts";
import { ChildRunner, childExited, type RpcRecord, type RunnerExit } from "./runner.ts";
import { readSessionItems } from "./session.ts";

/** Appended to the parent session when a run finishes; restores the panel after a reload. */
export const RUN_ENTRY = "subagents/run";
/** Appended when a background result has been delivered to the model. */
export const DELIVERED_ENTRY = "subagents/delivered";

/** The tool the parent is told about when it should look at a run. */
export const PANEL_HINT = "/agents";

export type RunStatus = "queued" | "starting" | "running" | "done" | "failed" | "aborted";
export type FinishedStatus = Exclude<RunStatus, "queued" | "starting" | "running">;
export type Activity =
	| { kind: "starting" }
	| { kind: "thinking" }
	| { kind: "writing" }
	| { kind: "tool"; label: string }
	| { kind: "idle" };

export type MessageFrom = "task" | "agent" | "user";
export type MessageMode = "prompt" | "steer" | "followUp";

export interface MessageItem {
	kind: "message";
	from: MessageFrom;
	mode: MessageMode;
	text: string;
	at: number;
}
export interface ThinkingItem {
	kind: "thinking";
	text: string;
	startedAt: number;
	endedAt?: number;
}
export interface TextItem {
	kind: "text";
	text: string;
	partial: boolean;
	at: number;
}
export interface ToolItem {
	kind: "tool";
	callId: string;
	name: string;
	args?: unknown;
	label: string;
	startedAt?: number;
	endedAt?: number;
	isError?: boolean;
	preview?: string;
}
export interface NoticeItem {
	kind: "notice";
	text: string;
	at: number;
	tone?: "warning" | "error" | "muted";
}
export type Item = MessageItem | ThinkingItem | TextItem | ToolItem | NoticeItem;

export interface QueuedMessage {
	text: string;
	mode: MessageMode;
	from: "agent" | "user";
	queuedAt: number;
	/** False while the message waits for the child's stream to come up. */
	sent?: boolean;
}

export interface RunEntryData {
	runId: string;
	agent: string;
	task: string;
	cwd: string;
	model?: string;
	source: "agent" | "user";
	background: boolean;
	status: FinishedStatus;
	startedAt: number;
	endedAt: number;
	usage: UsageTotals;
	tools: number;
	toolErrors: number;
	turns: number;
	sessionFile?: string;
	finalText?: string;
	error?: string;
	/** 1 for the first run of the task, then one more per resume. */
	segment: number;
}

export interface LaunchSpec {
	agent: AgentDef;
	task: string;
	cwd: string;
	model?: string;
	/** `provider/id`; recorded on the entry so a resume can rebuild the spec. */
	modelRef?: string;
	thinking?: string;
	tools?: string[];
	source: "agent" | "user";
	background: boolean;
}

export interface Run {
	runId: string;
	spec: LaunchSpec;
	get agent(): string;
	get task(): string;
	cwd: string;
	source: "agent" | "user";
	background: boolean;
	status: RunStatus;
	startedAt: number;
	endedAt?: number;
	activity: Activity;
	thinkingSince?: number;
	thinkingMs: number;
	tools: number;
	toolErrors: number;
	byName: Record<string, number>;
	turns: number;
	usage: UsageTotals;
	modelLabel?: string;
	stopReason?: string;
	items: Item[];
	openText?: TextItem;
	openThinking?: ThinkingItem;
	toolItems: Map<string, ToolItem>;
	queued: QueuedMessage[];
	/** Messages the user sent from the panel; reported back to the model with the result. */
	steeredByUser: string[];
	finalText?: string;
	error?: string;
	sessionFile?: string;
	sessionId?: string;
	child?: ChildRunner;
	keepAliveTimer?: ReturnType<typeof setTimeout>;
	segment: number;
	/** While queued: how many runs are ahead of this one. */
	queueAhead?: number;
	/** Bumped on every change; render caches key on it. */
	version: number;
}

/** What the model and the UI read about a run. */
export interface RunSnapshot {
	runId: string;
	agent: string;
	status: RunStatus;
	active: boolean;
	elapsedMs: number;
	activity: string;
	tools: number;
	toolErrors: number;
	turns: number;
	usage: UsageTotals;
	queued: number;
	steeredByUser: string[];
	/** The final text of a finished run (clipped), or the last text seen while running. */
	text?: string;
	error?: string;
	sessionFile?: string;
	background: boolean;
	segment: number;
}

export interface SendResult {
	snapshot: RunSnapshot;
	delivery: "steer" | "followUp" | "resumed" | "queued" | "error";
	error?: string;
}

/** What a wait ends with: the runs as they are, and why it ended early when it did. */
export interface WaitResult {
	snapshots: RunSnapshot[];
	/** Set when the wait was cut short (a user message reached the parent) while runs are still active. */
	interrupted?: string;
}

export interface RegistryConfig {
	invocation: { command: string; args: string[] };
	sessionDir: string;
	/** Depth of this process (0 in the parent); children run with depth + 1. */
	depth: number;
	/** Children started at once; 0 is unlimited. The rest wait in the queue. */
	maxConcurrent: number;
	keepAliveMs: number;
	/** Called when a run reaches a finished status, once per segment. */
	onFinished: (run: Run, entry: RunEntryData) => void;
	/** Called when a background result reaches the model (collected by a tool or delivered as a message). */
	onDelivered: (runId: string, segment: number) => void;
	/** Rebuilds a launch spec for a run restored from the session. */
	rebuildSpec: (entry: RunEntryData) => LaunchSpec | undefined;
}

export const RESULT_MAX_CHARS = 8000;
const PREVIEW_CHARS = 2000;

export function isActive(status: RunStatus): boolean {
	return status === "queued" || status === "starting" || status === "running";
}

export function isFinished(status: RunStatus): boolean {
	return !isActive(status);
}

interface StreamEvent {
	type: string;
	contentIndex?: number;
	delta?: string;
	content?: string;
	id?: string;
	toolName?: string;
	toolCall?: { id: string; name: string; arguments: unknown };
	error?: { message?: string } | string;
	reason?: string;
}

interface MessageLike {
	role?: string;
	content?: unknown;
	usage?: Parameters<typeof addUsage>[1];
	model?: string;
	stopReason?: string;
	errorMessage?: string;
	toolCallId?: string;
	toolName?: string;
	isError?: boolean;
}

function userText(content: unknown): string {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.map((part) => (part && typeof part === "object" && (part as { type?: string }).type === "text" ? (part as { text?: string }).text : ""))
			.filter(Boolean)
			.join("\n");
	}
	return "";
}

function lastText(run: Run): string {
	for (let i = run.items.length - 1; i >= 0; i--) {
		const item = run.items[i];
		if (item.kind === "text") return item.text;
	}
	return "";
}

function slug(name: string): string {
	const s = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
	return s || "agent";
}

function counterOf(runId: string): number {
	const match = /-(\d+)$/.exec(runId);
	return match ? Number(match[1]) : 0;
}

/** The system prompt every child gets in front of its agent prompt. */
export function childSystemPrompt(agentName: string, agentPrompt: string | undefined): string {
	const head = [
		`You are a subagent named "${agentName}", launched by a parent agent that uses pi.`,
		"You work in your own session and do not see the parent's conversation: the task message is all you know about it.",
		"Your final message is returned to the parent as the result of the task. Make it self-contained: state the outcome first, then what the parent needs to act on it.",
		"If you cannot finish, say exactly what blocks you instead of guessing.",
	].join("\n\n");
	return agentPrompt ? `${head}\n\n---\n\n${agentPrompt}` : head;
}

export class RunRegistry {
	private runs = new Map<string, Run>();
	private order: string[] = [];
	private entries = new Map<string, RunEntryData>();
	private entryOrder: string[] = [];
	private listeners = new Set<() => void>();
	private waiters: Waiter[] = [];
	private counter = 0;
	/** Usage already handed to pi, per run: tool results and pi.appendUsage never count a token twice. */
	private reported = new Map<string, UsageTotals>();
	private undelivered = new Set<string>();

	constructor(private readonly config: RegistryConfig) {}

	// --- queries -------------------------------------------------------------------------

	/** Runs started in this process, in launch order. */
	list(): Run[] {
		return this.order.map((id) => this.runs.get(id)).filter((r): r is Run => r !== undefined);
	}

	active(): Run[] {
		return this.list().filter((run) => isActive(run.status));
	}

	finished(): Run[] {
		return this.list().filter((run) => isFinished(run.status));
	}

	get(runId: string): Run | undefined {
		return this.runs.get(runId);
	}

	/** Finished entries: this process's runs plus the ones restored from the session. */
	history(): RunEntryData[] {
		const seen = new Set<string>();
		const result: RunEntryData[] = [];
		for (const run of this.finished()) {
			const entry = this.entries.get(run.runId);
			if (entry) {
				result.push(entry);
				seen.add(run.runId);
			}
		}
		for (const id of this.entryOrder) {
			if (seen.has(id)) continue;
			const entry = this.entries.get(id);
			if (entry) result.push(entry);
		}
		return result;
	}

	entry(runId: string): RunEntryData | undefined {
		return this.entries.get(runId);
	}

	knownIds(): string {
		const ids = [...this.runs.keys(), ...this.entryOrder].filter((id, i, all) => all.indexOf(id) === i);
		return ids.length ? ids.join(", ") : "none";
	}

	onChange(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	private notify(): void {
		for (const listener of this.listeners) listener();
	}

	// --- restore --------------------------------------------------------------------------

	restore(entries: RunEntryData[], undelivered: string[]): void {
		this.entries.clear();
		this.entryOrder = [];
		for (const entry of entries) {
			if (!this.entries.has(entry.runId)) this.entryOrder.push(entry.runId);
			this.entries.set(entry.runId, entry);
		}
		this.undelivered = new Set(undelivered);
		for (const entry of entries) this.counter = Math.max(this.counter, counterOf(entry.runId));
		// Entries restored from the session were accounted for before; runs still in memory keep what they reported.
		for (const entry of entries) if (!this.reported.has(entry.runId)) this.reported.set(entry.runId, { ...entry.usage });
		this.notify();
	}

	/** Background runs started by the model whose result it has not received yet. */
	pendingDeliveries(): RunEntryData[] {
		return this.history().filter((entry) => entry.background && entry.source === "agent" && this.undelivered.has(entry.runId));
	}

	/** Marks a background result as delivered to the model; recorded so a reload does not deliver it again. */
	markDelivered(runId: string): void {
		if (!this.undelivered.delete(runId)) return;
		this.config.onDelivered(runId, this.entries.get(runId)?.segment ?? 1);
	}

	// --- launch ---------------------------------------------------------------------------

	private createRun(spec: LaunchSpec): Run {
		const base = `${slug(spec.agent.name)}-${++this.counter}`;
		let runId = base;
		while (this.runs.has(runId)) runId = `${base}-${++this.counter}`;
		const run: Run = {
			runId,
			spec,
			get agent() {
				return spec.agent.name;
			},
			get task() {
				return spec.task;
			},
			cwd: spec.cwd,
			source: spec.source,
			background: spec.background,
			status: "queued",
			startedAt: Date.now(),
			activity: { kind: "starting" },
			thinkingMs: 0,
			tools: 0,
			toolErrors: 0,
			byName: {},
			turns: 0,
			usage: createUsage(),
			items: [],
			toolItems: new Map(),
			queued: [{ text: spec.task, mode: "prompt", from: spec.source, queuedAt: Date.now() }],
			steeredByUser: [],
			segment: 1,
			version: 0,
		};
		this.runs.set(runId, run);
		this.order.push(runId);
		return run;
	}

	/** Starts a run. Resolves when the child accepted the prompt (or failed to start), not when it finishes. */
	async launch(spec: LaunchSpec): Promise<Run> {
		const run = this.createRun(spec);
		if (this.slotsFree() > 0) {
			await this.startRun(run, spec);
		} else {
			this.updateQueuePositions();
		}
		this.notify();
		return run;
	}

	private slotsFree(): number {
		const cap = this.config.maxConcurrent > 0 ? this.config.maxConcurrent : Infinity;
		return Math.max(0, cap - this.list().filter((run) => run.status === "starting" || run.status === "running").length);
	}

	private pump(): void {
		while (this.slotsFree() > 0) {
			const next = this.list().find((run) => run.status === "queued");
			if (!next) break;
			void this.startRun(next, next.spec);
		}
		this.updateQueuePositions();
	}

	private updateQueuePositions(): void {
		let position = 0;
		for (const run of this.list()) {
			if (run.status !== "queued") continue;
			run.queueAhead = position++;
			run.version++;
		}
	}

	private async startRun(run: Run, spec: LaunchSpec, resumeMessage?: QueuedMessage): Promise<void> {
		run.status = "starting";
		run.activity = { kind: "starting" };
		run.version++;
		this.notify();
		const args = [...this.config.invocation.args, "--mode", "rpc", "--session-dir", this.config.sessionDir, "-n", run.runId];
		if (spec.model) args.push("--model", spec.model);
		if (spec.thinking) args.push("--thinking", spec.thinking);
		if (spec.tools && spec.tools.length > 0) args.push("--tools", spec.tools.join(","));
		if (resumeMessage) {
			if (!run.sessionFile) {
				run.error = "cannot resume: the run has no session file";
				this.finalize(run, "failed");
				return;
			}
			args.push("--session", run.sessionFile);
		} else {
			args.push("--append-system-prompt", childSystemPrompt(spec.agent.name, spec.agent.systemPrompt));
		}
		try {
			const child = await ChildRunner.start({
				command: this.config.invocation.command,
				args,
				cwd: run.cwd,
				env: { PI_SUBAGENTS_DEPTH: String(this.config.depth + 1) },
				onEvent: (event) => this.applyEvent(run, event),
				onExit: (info) => this.onChildExit(run, info),
			});
			run.child = child;
			if (isFinished(run.status)) {
				// Stopped while starting.
				void child.close();
				return;
			}
			if (!run.sessionFile) {
				const state = await child.getState<{ sessionFile?: string; sessionId?: string }>();
				run.sessionFile = state?.sessionFile;
				run.sessionId = state?.sessionId;
			}
			if (isFinished(run.status)) {
				void child.close();
				return;
			}
			const { disposition } = await child.prompt(resumeMessage ? resumeMessage.text : run.task);
			if (isFinished(run.status)) {
				void child.close();
				return;
			}
			if (disposition === "handled") this.notice(run, "the prompt was handled by an extension command; no run started", "warning");
		} catch (error) {
			if (isFinished(run.status)) {
				void run.child?.close();
				return;
			}
			run.error = error instanceof Error ? error.message : String(error);
			this.finalize(run, "failed");
			return;
		}
		this.pump();
	}

	private onChildExit(run: Run, info: RunnerExit): void {
		if (isActive(run.status)) {
			run.error = childExited(info);
			this.finalize(run, "failed");
			return;
		}
		if (run.keepAliveTimer) clearTimeout(run.keepAliveTimer);
		run.keepAliveTimer = undefined;
		run.child = undefined;
		run.version++;
		this.notify();
	}

	// --- events from the child --------------------------------------------------------------

	private applyEvent(run: Run, event: RpcRecord): void {
		const now = Date.now();
		switch (event.type) {
			case "agent_start":
				run.status = "running";
				run.activity = { kind: "idle" };
				void this.flushOutbound(run);
				break;
			case "message_start": {
				const message = event.message as MessageLike | undefined;
				if (message?.role === "user") this.deliverMessage(run, userText(message.content), now);
				break;
			}
			case "message_update":
				if (event.assistantMessageEvent) this.applyStreamEvent(run, event.assistantMessageEvent as StreamEvent, now);
				break;
			case "message_end": {
				const message = event.message as MessageLike | undefined;
				if (message?.role === "assistant") this.applyAssistantEnd(run, message, now);
				else if (message?.role === "toolResult") this.applyToolResult(run, message, now);
				break;
			}
			case "tool_execution_start": {
				const item = this.toolItem(run, String(event.toolCallId), String(event.toolName));
				item.startedAt = now;
				item.endedAt = undefined;
				item.isError = undefined;
				item.preview = undefined;
				item.args = event.args;
				item.label = describeToolCall(item.name, event.args);
				run.tools++;
				run.byName[item.name] = (run.byName[item.name] ?? 0) + 1;
				run.activity = { kind: "tool", label: item.label };
				break;
			}
			case "tool_execution_update": {
				const item = this.toolItem(run, String(event.toolCallId), String(event.toolName));
				item.preview = resultText(event.partialResult, PREVIEW_CHARS);
				break;
			}
			case "tool_execution_end": {
				const item = this.toolItem(run, String(event.toolCallId), String(event.toolName));
				if (item.startedAt === undefined) {
					item.startedAt = now - (typeof event.durationMs === "number" ? event.durationMs : 0);
					run.tools++;
					run.byName[item.name] = (run.byName[item.name] ?? 0) + 1;
				}
				item.endedAt = now;
				item.isError = event.isError === true;
				item.preview = resultText(event.result, PREVIEW_CHARS);
				if (item.isError) run.toolErrors++;
				if (run.activity.kind === "tool" && run.activity.label === item.label) run.activity = { kind: "idle" };
				break;
			}
			case "auto_retry_start":
				this.notice(run, `retry ${event.attempt}/${event.maxAttempts} in ${Math.round(Number(event.delayMs ?? 0) / 1000)}s: ${event.errorMessage ?? "transient error"}`, "warning");
				break;
			case "auto_retry_end":
				if (event.success === false) this.notice(run, `gave up retrying: ${event.finalError ?? "error"}`, "error");
				break;
			case "compaction_start":
				this.notice(run, "compacting context", "muted");
				break;
			case "compaction_end":
				if (event.errorMessage) this.notice(run, `compaction failed: ${event.errorMessage}`, "warning");
				break;
			case "agent_settled":
				this.settle(run, event.aborted === true);
				return;
			default:
				return; // not something the transcript shows
		}
		run.version++;
		this.notify();
	}

	private applyStreamEvent(run: Run, ev: StreamEvent, now: number): void {
		switch (ev.type) {
			case "thinking_start":
				if (!run.openThinking) {
					run.openThinking = { kind: "thinking", text: "", startedAt: now };
					run.items.push(run.openThinking);
				}
				if (run.thinkingSince === undefined) run.thinkingSince = now;
				run.activity = { kind: "thinking" };
				break;
			case "thinking_delta":
				if (!run.openThinking) {
					run.openThinking = { kind: "thinking", text: "", startedAt: now };
					run.items.push(run.openThinking);
					run.thinkingSince = now;
				}
				run.openThinking.text += ev.delta ?? "";
				run.activity = { kind: "thinking" };
				break;
			case "thinking_end":
				if (run.openThinking) {
					if (ev.content) run.openThinking.text = ev.content;
					run.openThinking.endedAt = now;
				}
				this.closeThinking(run, now);
				run.openThinking = undefined;
				if (run.activity.kind === "thinking") run.activity = { kind: "idle" };
				break;
			case "text_start":
				this.closeThinking(run, now);
				run.openThinking = undefined;
				if (!run.openText) {
					run.openText = { kind: "text", text: "", partial: true, at: now };
					run.items.push(run.openText);
				}
				run.activity = { kind: "writing" };
				break;
			case "text_delta":
				this.closeThinking(run, now);
				if (!run.openText) {
					run.openText = { kind: "text", text: "", partial: true, at: now };
					run.items.push(run.openText);
				}
				run.openText.text += ev.delta ?? "";
				run.activity = { kind: "writing" };
				break;
			case "text_end":
				if (run.openText) {
					if (ev.content !== undefined) run.openText.text = ev.content;
					run.openText.partial = false;
				}
				run.openText = undefined;
				break;
			case "toolcall_start": {
				const item = this.toolItem(run, String(ev.id), String(ev.toolName));
				item.label = describeToolCall(item.name, undefined);
				break;
			}
			case "toolcall_end": {
				const call = ev.toolCall;
				if (!call) break;
				const item = this.toolItem(run, call.id, call.name);
				item.name = call.name;
				item.args = call.arguments;
				item.label = describeToolCall(call.name, call.arguments);
				break;
			}
			case "done":
				this.closeOpen(run, now);
				break;
			case "error": {
				const message = typeof ev.error === "string" ? ev.error : ev.error?.message;
				if (message) this.notice(run, `stream error: ${message}`, "error");
				this.closeOpen(run, now);
				break;
			}
			default:
				return;
		}
	}

	private applyAssistantEnd(run: Run, message: MessageLike, now: number): void {
		run.turns++;
		if (message.usage) addUsage(run.usage, message.usage);
		if (message.model) run.modelLabel = message.model;
		run.stopReason = message.stopReason;
		if (message.stopReason === "error") run.error = message.errorMessage || "the model reported an error";
		const content = Array.isArray(message.content) ? (message.content as Array<Record<string, unknown>>) : [];
		for (const part of content) {
			if (part.type === "text" && run.openText) {
				run.openText.text = String(part.text ?? run.openText.text);
				run.openText.partial = false;
				run.openText = undefined;
			} else if (part.type === "toolCall") {
				const call = part as unknown as { id: string; name: string; arguments: unknown };
				const item = this.toolItem(run, call.id, call.name);
				if (item.args === undefined) {
					item.name = call.name;
					item.args = call.arguments;
					item.label = describeToolCall(call.name, call.arguments);
				}
			}
		}
		this.closeOpen(run, now);
		if (run.activity.kind === "thinking" || run.activity.kind === "writing") run.activity = { kind: "idle" };
	}

	private applyToolResult(run: Run, message: MessageLike, now: number): void {
		if (!message.toolCallId) return;
		const item = run.toolItems.get(message.toolCallId);
		if (!item || item.endedAt !== undefined) return;
		item.endedAt = now;
		item.isError = message.isError === true;
		item.preview = resultText({ content: message.content }, PREVIEW_CHARS);
		if (item.startedAt === undefined) {
			item.startedAt = now;
			run.tools++;
		}
	}

	private deliverMessage(run: Run, text: string, now: number): void {
		const head = text.slice(0, 40);
		const index = run.queued.findIndex((q) => q.text.slice(0, 40) === head || q.text.startsWith(head) || head.startsWith(q.text.slice(0, 40)));
		const queued = index === -1 ? undefined : run.queued.splice(index, 1)[0];
		// The first prompt of a run is its task, whoever typed it; later prompts carry their sender.
		const first = run.items.length === 0;
		const from: MessageFrom = queued ? (queued.mode === "prompt" && first ? "task" : queued.from) : first ? "task" : "agent";
		const mode: MessageMode = from === "task" ? "prompt" : (queued?.mode ?? "prompt");
		run.items.push({ kind: "message", from, mode, text, at: now });
	}

	private closeOpen(run: Run, now: number): void {
		if (run.openThinking) {
			run.openThinking.endedAt = now;
			run.openThinking = undefined;
		}
		this.closeThinking(run, now);
		if (run.openText) {
			run.openText.partial = false;
			run.openText = undefined;
		}
	}

	private closeThinking(run: Run, now: number): void {
		if (run.thinkingSince === undefined) return;
		run.thinkingMs += Math.max(0, now - run.thinkingSince);
		run.thinkingSince = undefined;
	}

	private toolItem(run: Run, callId: string, name: string): ToolItem {
		let item = run.toolItems.get(callId);
		if (!item) {
			item = { kind: "tool", callId, name, label: describeToolCall(name, undefined) };
			run.toolItems.set(callId, item);
			run.items.push(item);
		}
		return item;
	}

	private notice(run: Run, text: string, tone: NoticeItem["tone"]): void {
		run.items.push({ kind: "notice", text, at: Date.now(), tone });
	}

	// --- finishing ---------------------------------------------------------------------------

	private settle(run: Run, aborted: boolean): void {
		if (!isActive(run.status)) return;
		this.closeOpen(run, Date.now());
		const status: FinishedStatus = aborted ? "aborted" : run.stopReason === "error" ? "failed" : "done";
		this.finalize(run, status);
	}

	private finalize(run: Run, status: FinishedStatus): void {
		if (isFinished(run.status) && run.endedAt !== undefined) return;
		this.closeOpen(run, Date.now());
		// Messages still waiting for the child cannot be delivered to a finished run.
		for (const message of run.queued) this.notice(run, `not delivered, the subagent had finished: "${clip(message.text, 80)}"`, "warning");
		run.queued = [];
		run.status = status;
		run.endedAt = Date.now();
		run.activity = { kind: "idle" };
		if (run.finalText === undefined || status !== "done") run.finalText = lastText(run);
		if (status === "done") run.error = undefined;
		run.version++;
		const entry = this.toEntry(run);
		if (!this.entries.has(run.runId)) this.entryOrder.push(run.runId);
		this.entries.set(run.runId, entry);
		if (run.child && !run.child.isExited) {
			if (run.keepAliveTimer) clearTimeout(run.keepAliveTimer);
			run.keepAliveTimer = setTimeout(() => {
				run.keepAliveTimer = undefined;
				void run.child?.close();
			}, this.config.keepAliveMs);
		}
		this.config.onFinished(run, entry);
		if (run.background && run.source === "agent") this.undelivered.add(run.runId);
		this.notify();
		this.checkWaiters();
		this.pump();
	}

	private toEntry(run: Run): RunEntryData {
		return {
			runId: run.runId,
			agent: run.agent,
			task: run.task,
			cwd: run.cwd,
			model: run.modelLabel ?? run.spec.model,
			source: run.source,
			background: run.background,
			status: run.status as FinishedStatus,
			startedAt: run.startedAt,
			endedAt: run.endedAt ?? Date.now(),
			usage: { ...run.usage },
			tools: run.tools,
			toolErrors: run.toolErrors,
			turns: run.turns,
			sessionFile: run.sessionFile,
			finalText: clip(run.finalText ?? "", RESULT_MAX_CHARS),
			error: run.error,
			segment: run.segment,
		};
	}

	// --- operations -------------------------------------------------------------------------

	snapshot(run: Run): RunSnapshot {
		const now = Date.now();
		const end = isFinished(run.status) ? run.endedAt ?? now : now;
		return {
			runId: run.runId,
			agent: run.agent,
			status: run.status,
			active: isActive(run.status),
			elapsedMs: Math.max(0, end - run.startedAt),
			activity: activityLabel(run, now),
			tools: run.tools,
			toolErrors: run.toolErrors,
			turns: run.turns,
			usage: run.usage,
			queued: run.queued.length,
			steeredByUser: [...run.steeredByUser],
			text: isFinished(run.status) ? clip(run.finalText ?? "", RESULT_MAX_CHARS) || undefined : clip(lastText(run), 300) || undefined,
			error: run.error,
			sessionFile: run.sessionFile,
			background: run.background,
			segment: run.segment,
		};
	}

	snapshotEntry(entry: RunEntryData): RunSnapshot {
		return {
			runId: entry.runId,
			agent: entry.agent,
			status: entry.status,
			active: false,
			elapsedMs: Math.max(0, entry.endedAt - entry.startedAt),
			activity: `${entry.tools} ${entry.tools === 1 ? "tool" : "tools"}`,
			tools: entry.tools,
			toolErrors: entry.toolErrors,
			turns: entry.turns,
			usage: entry.usage,
			queued: 0,
			steeredByUser: [],
			text: clip(entry.finalText ?? "", RESULT_MAX_CHARS) || undefined,
			error: entry.error,
			sessionFile: entry.sessionFile,
			background: entry.background,
			segment: entry.segment,
		};
	}

	/** A run restored from the session, as a run object that can be resumed. */
	private materialize(entry: RunEntryData): Run {
		const existing = this.runs.get(entry.runId);
		if (existing) return existing;
		const spec = this.config.rebuildSpec(entry);
		if (!spec) throw new Error(`cannot rebuild the launch spec for ${entry.runId}`);
		const run = this.createRunFor(entry, spec);
		return run;
	}

	private createRunFor(entry: RunEntryData, spec: LaunchSpec): Run {
		const run: Run = {
			runId: entry.runId,
			spec,
			get agent() {
				return spec.agent.name;
			},
			get task() {
				return spec.task;
			},
			cwd: entry.cwd,
			source: entry.source,
			background: entry.background,
			status: entry.status,
			startedAt: entry.startedAt,
			endedAt: entry.endedAt,
			activity: { kind: "idle" },
			thinkingMs: 0,
			tools: entry.tools,
			toolErrors: entry.toolErrors,
			byName: {},
			turns: entry.turns,
			usage: { ...entry.usage },
			modelLabel: entry.model,
			items: [],
			toolItems: new Map(),
			queued: [],
			steeredByUser: [],
			finalText: entry.finalText,
			error: entry.error,
			sessionFile: entry.sessionFile,
			segment: entry.segment,
			version: 0,
		};
		this.runs.set(run.runId, run);
		this.order.push(run.runId);
		return run;
	}

	/** Transcript of a run that is not in memory, read from the child's session file. */
	async transcript(runId: string): Promise<Item[] | undefined> {
		const run = this.runs.get(runId);
		if (run && (run.items.length > 0 || isActive(run.status))) return run.items;
		const file = run?.sessionFile ?? this.entries.get(runId)?.sessionFile;
		if (!file) return run?.items;
		try {
			return await readSessionItems(file);
		} catch {
			return run?.items;
		}
	}

	async send(runIds: string[], message: string, mode: "steer" | "followUp", from: "agent" | "user"): Promise<SendResult[]> {
		const results: SendResult[] = [];
		for (const runId of runIds) {
			const run = this.runs.get(runId) ?? (this.entries.get(runId) ? this.materialize(this.entries.get(runId)!) : undefined);
			if (!run) {
				results.push({ snapshot: missing(runId), delivery: "error", error: `unknown run id` });
				continue;
			}
			results.push(await this.sendOne(run, message, mode, from));
		}
		this.notify();
		return results;
	}

	private async sendOne(run: Run, message: string, mode: "steer" | "followUp", from: "agent" | "user"): Promise<SendResult> {
		if (isFinished(run.status)) return this.resume(run, message, from);
		const outbound: QueuedMessage = { text: message, mode, from, queuedAt: Date.now() };
		run.queued.push(outbound);
		if (from === "user") run.steeredByUser.push(message);
		if (run.status !== "running" || !run.child || run.child.isExited) {
			// Queued or still starting: sent when the child's stream comes up (see flushOutbound).
			outbound.sent = false;
			return { snapshot: this.snapshot(run), delivery: "queued" };
		}
		try {
			if (mode === "steer") await run.child.steer(message);
			else await run.child.followUp(message);
			return { snapshot: this.snapshot(run), delivery: mode };
		} catch (error) {
			// The child settled between our check and the command: continue it instead.
			if (isActive(run.status) && run.child && !run.child.isExited) {
				return { snapshot: this.snapshot(run), delivery: "queued", error: errorText(error) };
			}
			run.queued.pop();
			return this.resume(run, message, from);
		}
	}

	/** Sends the messages that were queued before the child's stream was up. */
	private async flushOutbound(run: Run): Promise<void> {
		for (const message of run.queued) {
			if (message.sent !== false || !run.child || run.child.isExited) continue;
			message.sent = true;
			try {
				if (message.mode === "steer") await run.child.steer(message.text);
				else if (message.mode === "followUp") await run.child.followUp(message.text);
				else await run.child.prompt(message.text);
			} catch (error) {
				this.notice(run, `message not delivered: ${errorText(error)}`, "error");
			}
		}
	}

	private async resume(run: Run, message: string, from: "agent" | "user"): Promise<SendResult> {
		const entry = this.entries.get(run.runId);
		if (!run.sessionFile && entry) run.sessionFile = entry.sessionFile;
		if (!run.sessionFile) {
			run.error = "cannot resume: the run has no session file";
			return { snapshot: this.snapshot(run), delivery: "error", error: run.error };
		}
		run.segment++;
		run.status = "starting";
		run.startedAt = Date.now();
		run.endedAt = undefined;
		run.error = undefined;
		run.finalText = undefined;
		run.stopReason = undefined;
		run.activity = { kind: "starting" };
		this.notice(run, `resumed (message ${run.segment})`, "muted");
		const outbound: QueuedMessage = { text: message, mode: "prompt", from, queuedAt: Date.now() };
		run.queued.push(outbound);
		if (from === "user") run.steeredByUser.push(message);
		if (run.keepAliveTimer) clearTimeout(run.keepAliveTimer);
		run.keepAliveTimer = undefined;
		run.version++;
		this.notify();
		if (run.child && !run.child.isExited) {
			try {
				await run.child.prompt(message);
				return { snapshot: this.snapshot(run), delivery: "resumed" };
			} catch (error) {
				run.queued.pop();
				run.error = errorText(error);
				this.finalize(run, "failed");
				return { snapshot: this.snapshot(run), delivery: "error", error: run.error };
			}
		}
		await this.startRun(run, run.spec, outbound);
		return { snapshot: this.snapshot(run), delivery: isFinished(run.status) && run.status === "failed" ? "error" : "resumed", error: run.error };
	}

	/**
	 * Waits until every listed run (default: all active runs) is finished, the timeout passes, `signal`
	 * aborts, or the wait is interrupted (see `interruptWaits`).
	 */
	async wait(runIds: string[] | undefined, timeoutMs: number | undefined, signal: AbortSignal | undefined): Promise<WaitResult> {
		const targets = (runIds ?? this.active().map((run) => run.runId))
			.map((id) => this.runs.get(id) ?? this.entries.get(id))
			.filter((r): r is Run | RunEntryData => r !== undefined);
		if (targets.every((t) => ("spec" in t ? isFinished(t.status) : true))) return { snapshots: this.snapshotsOf(targets) };
		return new Promise<WaitResult>((resolve) => {
			const ids = new Set(targets.map((t) => t.runId));
			let timer: ReturnType<typeof setTimeout> | undefined;
			let onAbort: (() => void) | undefined;
			const finish = (interrupted?: string) => {
				if (timer) clearTimeout(timer);
				if (onAbort && signal) signal.removeEventListener("abort", onAbort);
				this.waiters = this.waiters.filter((w) => w !== waiter);
				resolve({ snapshots: this.snapshotsOf(targets), interrupted });
			};
			const waiter: Waiter = { ids, finish };
			this.waiters.push(waiter);
			if (timeoutMs && timeoutMs > 0) timer = setTimeout(() => finish(), timeoutMs);
			if (signal) {
				if (signal.aborted) {
					finish();
					return;
				}
				onAbort = () => finish();
				signal.addEventListener("abort", onAbort, { once: true });
			}
		});
	}

	private snapshotsOf(targets: Array<Run | RunEntryData>): RunSnapshot[] {
		return targets.map((t) => ("spec" in t ? this.snapshot(t) : this.snapshotEntry(t)));
	}

	private checkWaiters(): void {
		for (const waiter of [...this.waiters]) {
			if ([...waiter.ids].every((id) => {
				const run = this.runs.get(id);
				return run ? isFinished(run.status) : true;
			})) {
				waiter.finish();
			}
		}
	}

	/**
	 * Ends every pending wait now, with its runs as they are. The parent is about to receive a
	 * message, and a steer only reaches it once the current tool batch ends: a blocking wait would
	 * hold the batch for as long as the children run. Returns how many waits were cut short.
	 */
	interruptWaits(reason: string): number {
		const waiters = this.waiters;
		this.waiters = [];
		for (const waiter of waiters) waiter.finish(reason);
		return waiters.length;
	}

	/**
	 * The usage of these runs not reported to pi yet (finished or not); marks it reported. Runs
	 * finished outside a tool's view are accounted for through `pi.appendUsage`, the others through
	 * the tool result, so each token is counted exactly once, across resumes too.
	 */
	claimUsage(runs: Array<{ runId: string; usage: UsageTotals }>): UsageTotals {
		const total = createUsage();
		for (const run of runs) {
			const seen = this.reported.get(run.runId);
			if (!seen || seen.totalTokens < run.usage.totalTokens || seen.cost < run.usage.cost) {
				addUsage(total, usageDelta(run.usage, seen));
				this.reported.set(run.runId, { ...run.usage });
			}
		}
		return total;
	}

	/**
	 * A run launched as blocking keeps running in the background: its result is delivered when it
	 * finishes, and its usage is recorded there, as for any background run.
	 */
	toBackground(runId: string): void {
		const run = this.runs.get(runId);
		if (run) run.background = true;
	}

	async stop(runIds: string[]): Promise<RunSnapshot[]> {
		const results: RunSnapshot[] = [];
		for (const runId of runIds) {
			const run = this.runs.get(runId);
			if (!run || isFinished(run.status)) {
				results.push(run ? this.snapshot(run) : missing(runId));
				continue;
			}
			if (run.status === "queued") {
				run.error = "stopped before it started";
				this.finalize(run, "aborted");
				results.push(this.snapshot(run));
				continue;
			}
			if (run.status === "starting" || !run.child || run.child.isExited) {
				this.finalize(run, "aborted");
				results.push(this.snapshot(run));
				continue;
			}
			try {
				await run.child.abort();
			} catch {
				/* the exit path below handles a dead child */
			}
			if (isActive(run.status)) {
				if (run.child && !run.child.isExited) await run.child.close();
				this.finalize(run, "aborted");
			}
			void run.child?.close();
			results.push(this.snapshot(run));
		}
		this.notify();
		return results;
	}

	/** Stops every child now: the session is switching, reloading or exiting. */
	async shutdown(): Promise<void> {
		const runs = this.list();
		for (const run of runs) {
			if (run.keepAliveTimer) clearTimeout(run.keepAliveTimer);
			run.keepAliveTimer = undefined;
			if (run.status === "queued") {
				run.error = "stopped: session ended";
				this.finalize(run, "aborted");
			}
		}
		await Promise.all(runs.filter((run) => run.child).map((run) => run.child!.close()));
	}
}

interface Waiter {
	ids: Set<string>;
	/** Ends a wait for good: off the list, timers and listeners gone. */
	finish: (interrupted?: string) => void;
}

function missing(runId: string): RunSnapshot {
	return {
		runId,
		agent: "?",
		status: "failed",
		active: false,
		elapsedMs: 0,
		activity: "unknown",
		tools: 0,
		toolErrors: 0,
		turns: 0,
		usage: createUsage(),
		queued: 0,
		steeredByUser: [],
		error: `unknown run id "${runId}"`,
		background: false,
		segment: 1,
	};
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function thinkingElapsed(run: Run, now: number): number {
	return run.thinkingMs + (run.thinkingSince === undefined ? 0 : Math.max(0, now - run.thinkingSince));
}

/** What a run is doing right now, as one short phrase. */
export function activityLabel(run: Run, now: number): string {
	let label: string;
	switch (run.status) {
		case "queued":
			label = run.queueAhead ? `queued, ${run.queueAhead} ahead` : "queued";
			break;
		case "starting":
			label = "starting";
			break;
		default:
			switch (run.activity.kind) {
				case "thinking":
					label = `thinking ${formatDuration(thinkingElapsed(run, now))}`;
					break;
				case "tool":
					label = run.activity.label;
					break;
				case "writing":
					label = "writing";
					break;
				case "starting":
					label = "starting";
					break;
				case "idle":
					label = "working";
					break;
			}
	}
	if (run.queued.length > 0 && run.status !== "queued") label += ` · ${run.queued.length} queued`;
	return label;
}
