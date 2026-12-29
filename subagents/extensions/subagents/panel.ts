/**
 * The agents panel: a modal overlay with the list of runs and agents, the live transcript of one
 * run, and an input line for steering a subagent or launching an agent by hand.
 *
 * It covers the terminal but for a margin (95% wide, the height minus two rows) in every view: a
 * terminal cannot blur the chat behind an overlay, so the panel hides it instead.
 *
 *   list ─ enter ─ run ─ esc ─ list ─ esc ─ close
 *   i on a run: input (steer / follow-up / resume); enter on an agent: input (task)
 */
import type { ExtensionUIContext, Theme } from "@earendil-works/pi-coding-agent";
import { getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import {
	decodePrintableKey,
	Input,
	Markdown,
	type Component,
	type Focusable,
	type KeybindingsManager,
	matchesKey,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
	type TUI,
} from "@earendil-works/pi-tui";
import type { AgentDef } from "./agents.ts";
import { clip, firstLine, formatDuration, formatUsage } from "./format.ts";
import { isActive, type Item, type Run, type RunRegistry, type RunSnapshot } from "./runs.ts";

export const RESULT_MESSAGE = "subagents/result";

export interface PanelDeps {
	registry: RunRegistry;
	agents: () => AgentDef[];
	/** Starts a run by hand: background, source "user". */
	launch: (agent: AgentDef, task: string) => Promise<Run>;
	/** Hands a finished result to the parent model. */
	sendResult: (snapshot: RunSnapshot) => void;
	notify: (message: string, type?: "info" | "warning" | "error") => void;
}

export async function openPanel(deps: PanelDeps, ui: ExtensionUIContext, initialRunId?: string): Promise<void> {
	await ui.custom<void>(
		(tui, theme, keybindings, done) => new AgentsPanel(deps, tui, theme, keybindings, done, initialRunId),
		{
			overlay: true,
			overlayOptions: { anchor: "right-center", width: "95%", margin: 1 },
		},
	);
}

type Row =
	| { kind: "header"; text: string }
	| { kind: "run"; runId: string; snapshot: RunSnapshot; active: boolean }
	| { kind: "agent"; def: AgentDef };

interface InputState {
	mode: "task" | "steer" | "followUp" | "prompt";
	agent?: AgentDef;
	runId?: string;
	field: Input;
}

const MIN_LINES = 10;

/** Single-key commands on the Russian layout, so they work on both layouts. */
const KEY_ALIASES: Record<string, string> = { ч: "x", ш: "i", к: "r", ь: "m" };

/** The frame's box drawing: heavy lines, so a panel this size reads as a solid modal. */
const BOX = { tl: "┏", tr: "┓", bl: "┗", br: "┛", h: "━", v: "┃" } as const;

export class AgentsPanel implements Component, Focusable {
	focused = false;

	private view: "list" | "run" | "input" = "list";
	private selected = 0;
	private runId: string | undefined;
	private loadedItems: Item[] | undefined;
	private loadedFor: string | undefined;
	private scroll = 0;
	private showThinking = false;
	private expandTools = false;
	private input: InputState | undefined;
	private cached: { key: string; lines: string[] } | undefined;
	private readonly markdown = new WeakMap<Item, Markdown>();
	private readonly unsubscribe: () => void;
	private readonly timer: ReturnType<typeof setInterval>;

	constructor(
		private readonly deps: PanelDeps,
		private readonly tui: TUI,
		private readonly theme: Theme,
		private readonly keybindings: KeybindingsManager,
		private readonly done: () => void,
		initialRunId?: string,
	) {
		this.unsubscribe = deps.registry.onChange(() => tui.requestRender());
		this.timer = setInterval(() => tui.requestRender(), 1000);
		if (initialRunId) this.openRun(initialRunId);
	}

	dispose(): void {
		this.unsubscribe();
		clearInterval(this.timer);
	}

	invalidate(): void {
		this.cached = undefined;
	}

	// --- rendering -------------------------------------------------------------------------

	render(width: number): readonly string[] {
		const key = [
			width,
			this.tui.terminal.rows,
			this.view,
			this.selected,
			this.scroll,
			this.showThinking,
			this.expandTools,
			this.runId,
			this.loadedFor,
			this.loadedItems?.length,
			this.input?.field.getValue(),
			this.input?.mode,
			Math.floor(Date.now() / 1000),
			this.deps.registry.list().reduce((sum, run) => sum + run.version, 0),
			this.deps.registry.history().length,
			this.deps.agents().length,
		].join("|");
		if (this.cached && this.cached.key === key) return this.cached.lines;
		const lines = this.frame(width);
		this.cached = { key, lines };
		return lines;
	}

	private frame(width: number): string[] {
		const inner = Math.max(20, width - 4);
		const maxLines = Math.max(MIN_LINES + 2, this.tui.terminal.rows - 2);
		const budget = maxLines - 2; // borders
		const { title, body, footer } =
			this.view === "list" ? this.listView(inner, budget) : this.view === "run" ? this.runView(inner, budget) : this.inputView(inner);
		const th = this.theme;
		const { tl, tr, bl, br, h, v } = BOX;
		const heading = ` ${title} `;
		const top = `${th.fg("border", `${tl}${h}`)}${th.fg("accent", th.bold(heading))}${th.fg("border", `${h.repeat(Math.max(0, inner - visibleWidth(heading) - 1))}${tr}`)}`;
		const row = (text: string) => `${th.fg("border", v)}${pad(text, inner)}${th.fg("border", v)}`;
		const bottom = th.fg("border", `${bl}${h.repeat(inner)}${br}`);
		const bodyHeight = Math.max(1, maxLines - 3);
		const bodyLines = body.slice(0, bodyHeight).map(row);
		while (bodyLines.length < bodyHeight) bodyLines.push(row(""));
		return [top, ...bodyLines, row(footer), bottom].map((line) => truncateToWidth(line, width));
	}

	private listView(inner: number, budget: number): { title: string; body: string[]; footer: string } {
		const th = this.theme;
		const rows = this.listRows();
		const selectable = rows.map((row, index) => (row.kind === "header" ? -1 : index)).filter((i) => i >= 0);
		const selectedRow = selectable[Math.min(this.selected, selectable.length - 1)] ?? 0;
		const lines = rows.map((row, index) => {
			if (row.kind === "header") {
				if (row.text.startsWith("  ")) return th.fg("dim", row.text);
				return `${th.fg("borderMuted", "──")} ${th.fg("muted", th.bold(row.text))} ${th.fg("borderMuted", "─".repeat(Math.max(0, inner - visibleWidth(row.text) - 5)))}`;
			}
			return `${index === selectedRow ? th.fg("accent", "▸ ") : "  "}${this.rowText(row, inner - 2)}`;
		});
		const visibleRows = Math.max(1, budget - 2);
		const start = Math.max(0, Math.min(selectedRow - Math.floor(visibleRows / 2), lines.length - visibleRows));
		const window = lines.slice(start, start + visibleRows);
		if (start + visibleRows < lines.length) window.push(th.fg("dim", `  … ${lines.length - start - visibleRows} more below`));
		return { title: "Agents", body: ["", ...window], footer: th.fg("dim", "↑↓ move · enter open / launch · i message · x stop · r rerun · esc close") };
	}

	private listRows(): Row[] {
		const registry = this.deps.registry;
		const rows: Row[] = [];
		rows.push({ kind: "header", text: "Running" });
		const active = registry.active();
		if (active.length === 0) rows.push({ kind: "header", text: "  (none)" });
		for (const run of active) rows.push({ kind: "run", runId: run.runId, snapshot: registry.snapshot(run), active: true });
		rows.push({ kind: "header", text: "Finished" });
		const history = registry.history();
		if (history.length === 0) rows.push({ kind: "header", text: "  (none)" });
		for (const entry of [...history].reverse()) {
			const run = registry.get(entry.runId);
			rows.push({ kind: "run", runId: entry.runId, snapshot: run ? registry.snapshot(run) : registry.snapshotEntry(entry), active: false });
		}
		rows.push({ kind: "header", text: "Available" });
		for (const def of this.deps.agents()) rows.push({ kind: "agent", def });
		return rows;
	}

	private rowText(row: Row, width: number): string {
		const th = this.theme;
		if (row.kind === "agent") {
			const tools = row.def.tools ? row.def.tools.join(" ") : "all tools";
			return truncateToWidth(
				`${th.fg("accent", row.def.name)} ${th.fg("muted", `· ${tools} ·`)} ${th.fg("dim", row.def.description)}`,
				width,
			);
		}
		const s = row.snapshot;
		const glyph = glyphOf(s.status, th);
		if (s.active) {
			const elapsed = s.status === "queued" ? "" : formatDuration(s.elapsedMs);
			return truncateToWidth(`${glyph} ${th.fg("accent", s.runId)} ${th.fg("muted", [elapsed, s.activity].filter(Boolean).join(" · "))}`, width);
		}
		const stats = [`${s.tools} ${s.tools === 1 ? "tool" : "tools"}${s.toolErrors ? ` (${s.toolErrors} failed)` : ""}`, formatUsage(s.usage)]
			.filter(Boolean)
			.join(" · ");
		const error = s.status === "failed" && s.error ? ` ${th.fg("error", clip(s.error, 60))}` : "";
		return truncateToWidth(`${glyph} ${th.fg("accent", s.runId)} ${th.fg("muted", `${formatDuration(s.elapsedMs)} · ${stats}`)}${error}`, width);
	}

	private runView(inner: number, budget: number): { title: string; body: string[]; footer: string } {
		const th = this.theme;
		const run = this.runId ? this.deps.registry.get(this.runId) : undefined;
		const entry = this.runId ? this.deps.registry.entry(this.runId) : undefined;
		if (!run && !entry) return { title: "Agents", body: ["", "  (run not found)"], footer: th.fg("dim", "esc back") };
		const snapshot = run ? this.deps.registry.snapshot(run) : this.deps.registry.snapshotEntry(entry!);
		const model = run?.modelLabel ?? entry?.model;
		const right = [snapshot.active ? snapshot.activity : snapshot.status, formatDuration(snapshot.elapsedMs), model, formatUsage(snapshot.usage)]
			.filter(Boolean)
			.join(" · ");
		const head = withRightHint(
			`${glyphOf(snapshot.status, th)} ${th.fg("accent", th.bold(snapshot.runId))} ${th.fg("muted", `(${snapshot.agent})`)}`,
			th.fg("dim", right),
			inner,
		);
		const task = run?.task ?? entry?.task ?? "";
		const taskLine = `${th.fg("muted", "Task: ")}${th.fg("dim", clip(firstLine(task), Math.max(20, inner - 7)))}`;
		const bodyHeight = Math.max(3, budget - 6);
		const items = this.itemsFor(snapshot.runId);
		const all = items.flatMap((item) => this.itemLines(item, inner - 1));
		const scroll = Math.max(0, Math.min(this.scroll, Math.max(0, all.length - bodyHeight)));
		const window = scroll > 0 ? all.slice(all.length - bodyHeight - scroll, all.length - scroll) : all.slice(-bodyHeight);
		const hints = [
			`${this.keyText("app.thinking.toggle", "ctrl+t")} thinking`,
			`${this.keyText("app.tools.expand", "ctrl+o")} tools`,
			snapshot.active ? "i message · x stop" : "i message · m send to agent",
			scroll > 0 ? "end to follow" : "",
			"esc back",
		].filter(Boolean);
		return { title: snapshot.runId, body: ["", head, taskLine, "", ...window, ""], footer: th.fg("dim", hints.join(" · ")) };
	}

	private itemsFor(runId: string): Item[] {
		const run = this.deps.registry.get(runId);
		if (run && (run.items.length > 0 || isActive(run.status))) return run.items;
		if (this.loadedFor === runId && this.loadedItems) return this.loadedItems;
		if (this.loadedFor !== runId) {
			this.loadedFor = runId;
			this.loadedItems = undefined;
			void this.deps.registry
				.transcript(runId)
				.then((items) => {
					if (this.loadedFor === runId) {
						this.loadedItems = items;
						this.cached = undefined;
						this.tui.requestRender();
					}
				})
				.catch(() => undefined);
		}
		return run?.items ?? [];
	}

	private itemLines(item: Item, width: number): string[] {
		const th = this.theme;
		switch (item.kind) {
			case "message": {
				const who = item.from === "user" ? "you" : item.from;
				const color = item.from === "user" ? "accent" : "muted";
				const label = `↳ ${item.mode === "prompt" ? "" : `${item.mode} `}(${who}): `;
				return wrapTextWithAnsi(`${th.fg(color, label)}${th.fg("dim", clip(item.text, 2000))}`, width).map((line) => ` ${line}`);
			}
			case "thinking": {
				const elapsed = formatDuration((item.endedAt ?? Date.now()) - item.startedAt);
				const head = ` ${th.fg("accent", "●")} ${th.fg("dim", th.italic(`Thinking ${elapsed}`))}`;
				if (!this.showThinking || !item.text.trim()) return [head];
				return [head, ...wrapTextWithAnsi(th.fg("dim", item.text.trim()), width - 2).map((line) => `   ${line}`)];
			}
			case "text": {
				if (!item.text.trim()) return [];
				return ["", ...this.markdownLines(item, width - 1).map((line) => ` ${line}`)];
			}
			case "tool": {
				const running = item.startedAt !== undefined && item.endedAt === undefined;
				const pending = item.startedAt === undefined;
				const mark = item.isError ? th.fg("error", "✗") : running ? th.fg("accent", "●") : pending ? th.fg("dim", "○") : th.fg("success", "✓");
				const duration = item.startedAt !== undefined ? th.fg("dim", ` ${formatDuration((item.endedAt ?? Date.now()) - item.startedAt)}`) : "";
				const head = ` ${mark} ${th.fg("toolTitle", item.label)}${duration}${item.isError ? th.fg("error", " · failed") : ""}`;
				if (!this.expandTools) return [head];
				const detail: string[] = [];
				if (item.args !== undefined && Object.keys(item.args as object).length > 0) {
					detail.push(...wrapTextWithAnsi(th.fg("dim", `args: ${JSON.stringify(item.args)}`), width - 2).map((l) => `   ${l}`));
				}
				const preview = item.preview?.split("\n") ?? [];
				detail.push(...preview.slice(0, 12).map((l) => `   ${th.fg("toolOutput", truncateToWidth(l, Math.max(1, width - 3)))}`));
				if (preview.length > 12) detail.push(th.fg("dim", "   …"));
				return [head, ...detail];
			}
			default: {
				const color = item.tone === "error" ? "error" : item.tone === "warning" ? "warning" : "dim";
				return [th.fg(color, ` ↳ ${item.text}`)];
			}
		}
	}

	private markdownLines(item: Item, width: number): string[] {
		if (item.kind !== "text") return [];
		let component = this.markdown.get(item);
		if (!component) {
			try {
				component = new Markdown(item.text, 0, 0, getMarkdownTheme());
				this.markdown.set(item, component);
			} catch {
				return wrapTextWithAnsi(item.text, width);
			}
		}
		if (item.partial) component.setText(item.text);
		try {
			return [...component.render(width)];
		} catch {
			return wrapTextWithAnsi(item.text, width);
		}
	}

	private inputView(inner: number): { title: string; body: string[]; footer: string } {
		const th = this.theme;
		const state = this.input;
		if (!state) return { title: "Agents", body: [""], footer: "" };
		const title = state.mode === "task" ? `New run: ${state.agent?.name ?? ""}` : `Message to ${state.runId ?? ""}`;
		const hint =
			state.mode === "task"
				? clip(state.agent?.description ?? "", Math.max(10, inner - 2))
				: state.mode === "steer"
					? "steer: delivered after the subagent's current tool batch, before its next step"
					: state.mode === "followUp"
						? "follow-up: delivered when the subagent finishes its current task"
						: "the subagent has finished; this resumes its session";
		state.field.focused = this.focused;
		const footer =
			state.mode === "steer"
				? "enter send steer · alt+enter send follow-up · esc cancel"
				: state.mode === "task"
					? "enter launch in the background · esc cancel"
					: "enter send · esc cancel";
		return { title, body: ["", ` ${th.fg("dim", hint)}`, "", ...state.field.render(inner - 1).map((line) => ` ${line}`), ""], footer: th.fg("dim", footer) };
	}

	// --- input -----------------------------------------------------------------------------

	handleInput(data: string): void {
		if (this.view === "input") {
			this.handleInputView(data);
			return;
		}
		const kb = this.keybindings;
		const letter = typedLetter(data);
		const command = KEY_ALIASES[letter] ?? letter;
		if (kb.matches(data, "tui.select.cancel")) {
			if (this.view === "run") {
				this.view = "list";
				this.cached = undefined;
			} else this.done();
			return;
		}
		if (this.view === "list") {
			const rows = this.listRows().filter((row) => row.kind !== "header");
			const move = (delta: number) => {
				this.selected = Math.max(0, Math.min(rows.length - 1, this.selected + delta));
				this.cached = undefined;
			};
			if (kb.matches(data, "tui.select.up")) return move(-1);
			if (kb.matches(data, "tui.select.down")) return move(1);
			if (kb.matches(data, "tui.select.pageUp")) return move(-Math.max(1, Math.floor(this.tui.terminal.rows / 2)));
			if (kb.matches(data, "tui.select.pageDown")) return move(Math.max(1, Math.floor(this.tui.terminal.rows / 2)));
			const row = rows[this.selected];
			if (!row) return;
			if (kb.matches(data, "tui.select.confirm")) {
				if (row.kind === "agent") this.startInput({ mode: "task", agent: row.def });
				else this.openRun(row.runId);
				return;
			}
			if (row.kind === "run") {
				if (command === "i") return this.startInput({ mode: row.active ? "steer" : "prompt", runId: row.runId });
				if (command === "x" && row.active) return this.stop(row.runId);
				if (command === "r" && !row.active) return this.rerun(row.runId);
			}
			return;
		}
		// run view
		const scroll = (lines: number) => {
			this.scroll = Math.max(0, this.scroll + lines);
			this.cached = undefined;
		};
		const page = Math.max(1, Math.floor(this.tui.terminal.rows / 2));
		if (kb.matches(data, "tui.select.up")) return scroll(page);
		if (kb.matches(data, "tui.select.down")) return scroll(-page);
		if (kb.matches(data, "tui.select.pageUp")) return scroll(page);
		if (kb.matches(data, "tui.select.pageDown")) return scroll(-page);
		if (matchesKey(data, "end")) return scroll(-Number.MAX_SAFE_INTEGER);
		if (kb.matches(data, "app.thinking.toggle")) {
			this.showThinking = !this.showThinking;
			this.cached = undefined;
			return;
		}
		if (kb.matches(data, "app.tools.expand")) {
			this.expandTools = !this.expandTools;
			this.cached = undefined;
			return;
		}
		const runId = this.runId;
		const run = runId ? this.deps.registry.get(runId) : undefined;
		const active = run ? isActive(run.status) : false;
		if (command === "i" && runId) return this.startInput({ mode: active ? "steer" : "prompt", runId });
		if (command === "x" && active && runId) return this.stop(runId);
		if (command === "m" && run && !active) {
			this.deps.sendResult(this.deps.registry.snapshot(run));
			this.deps.notify(`Result of ${runId} sent to the agent`, "info");
		}
	}

	private handleInputView(data: string): void {
		const state = this.input;
		if (!state) return;
		const kb = this.keybindings;
		if (kb.matches(data, "tui.select.cancel")) {
			this.input = undefined;
			this.view = this.runId ? "run" : "list";
			this.cached = undefined;
			return;
		}
		const followUp = state.mode === "steer" && kb.matches(data, "app.message.followUp");
		if (followUp || kb.matches(data, "tui.input.submit")) {
			const text = state.field.getValue().trim();
			if (!text) return;
			const mode = followUp ? "followUp" : state.mode;
			this.input = undefined;
			if (mode === "task" && state.agent) {
				const agent = state.agent;
				void this.deps
					.launch(agent, text)
					.then((run) => this.openRun(run.runId))
					.catch((error) => this.deps.notify(`Failed to start ${agent.name}: ${String(error)}`, "error"));
				return;
			}
			const runId = state.runId;
			if (!runId) return;
			this.openRun(runId);
			void this.deps.registry
				.send([runId], text, mode === "prompt" ? "steer" : mode, "user")
				.then((results) => {
					const result = results[0];
					if (result?.delivery === "error") this.deps.notify(`${runId}: ${result.error ?? "failed"}`, "error");
				})
				.catch((error) => this.deps.notify(`${runId}: ${String(error)}`, "error"));
			return;
		}
		state.field.handleInput(data);
		this.cached = undefined;
	}

	private stop(runId: string): void {
		void this.deps.registry.stop([runId]).catch((error) => this.deps.notify(`Failed to stop ${runId}: ${String(error)}`, "error"));
	}

	private startInput(options: { mode: InputState["mode"]; runId?: string; agent?: AgentDef }): void {
		this.input = { ...options, field: new Input() };
		this.input.field.focused = this.focused;
		this.view = "input";
		this.cached = undefined;
	}

	private openRun(runId: string): void {
		this.runId = runId;
		this.view = "run";
		this.scroll = 0;
		this.cached = undefined;
	}

	private rerun(runId: string): void {
		const entry = this.deps.registry.entry(runId);
		const run = this.deps.registry.get(runId);
		if (!entry) return;
		const def = this.deps.agents().find((agent) => agent.name === entry.agent);
		if (!def) {
			this.deps.notify(`Agent "${entry.agent}" is no longer available`, "warning");
			return;
		}
		void this.deps
			.launch(def, run?.task ?? entry.task)
			.then((newRun) => this.openRun(newRun.runId))
			.catch((error) => this.deps.notify(`Failed to start ${def.name}: ${String(error)}`, "error"));
	}

	private keyText(id: string, fallback: string): string {
		try {
			const keys = this.keybindings.getKeys(id as Parameters<KeybindingsManager["getKeys"]>[0]);
			return keys.length > 0 ? String(keys[0]) : fallback;
		} catch {
			return fallback;
		}
	}
}

function pad(line: string, width: number): string {
	const gap = width - visibleWidth(line);
	return gap > 0 ? `${line}${" ".repeat(gap)}` : truncateToWidth(line, width);
}

function withRightHint(line: string, hint: string, width: number): string {
	const gap = width - visibleWidth(line) - visibleWidth(hint);
	return gap >= 2 ? `${line}${" ".repeat(gap)}${hint}` : hint ? `${line}  ${hint}` : line;
}

function glyphOf(status: RunSnapshot["status"], th: Theme): string {
	switch (status) {
		case "done":
			return th.fg("success", "✓");
		case "failed":
			return th.fg("error", "✗");
		case "aborted":
			return th.fg("warning", "⚠");
		case "queued":
			return th.fg("dim", "○");
		default:
			return th.fg("accent", "●");
	}
}

/** The printable character a key sequence types, if any (`"x"`, `"ч"`); empty for control keys. */
function typedLetter(data: string): string {
	if (data.length === 1 && data.charCodeAt(0) >= 32) return data;
	return decodePrintableKey(data) ?? "";
}
