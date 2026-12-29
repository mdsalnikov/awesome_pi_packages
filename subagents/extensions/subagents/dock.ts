/**
 * The dock: the subagent list under the prompt, the way Antigravity's CLI shows its agents.
 *
 *    ┌ > find where the token is verified_ ───────────────────────────┐
 *    └─────────────────────────────────────────────────────────────────┘
 *      ▸ ● scout-1  12s · read src/a.ts          ↓ agents · ctrl+shift+m send now
 *        ● general-2  3s · thinking 4s
 *        ○ researcher-3 queued, 1 ahead
 *        ✓ reviewer-4 done · 20s · 3 tools                          +2 more ↓
 *
 * ↓ from the prompt enters the list: the editor gives the key away when it has no use for it
 * (cursor on the last line, no autocomplete, not walking prompt history). ↑↓ move, enter opens
 * the panel on the run, esc returns to the prompt; any other key returns to the prompt and is
 * typed there. At most VISIBLE_ROWS rows are shown, the rest scroll with the selection. Finished
 * runs stay listed for FINISHED_VISIBLE_MS, so their result can be opened.
 */
import { type KeybindingsManager, CustomEditor, type Theme } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	type EditorTheme,
	truncateToWidth,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { formatDuration, formatUsage } from "./format.ts";
import { isActive, type RunRegistry, type RunSnapshot } from "./runs.ts";
import { glyph } from "./tools.ts";

export const DOCK_KEY = "subagents";
export const VISIBLE_ROWS = 4;
/** A finished run stays in the dock this long after it ended. */
export const FINISHED_VISIBLE_MS = 10 * 60_000;
const TICK_MS = 1000;

export interface DockRow {
	runId: string;
	startedAt: number;
	endedAt?: number;
	snapshot: RunSnapshot;
}

/**
 * Which runs the dock lists: the active ones on top in launch order, so a new run is always in
 * view, then the recently finished ones, the freshest first.
 */
export function dockRows(registry: RunRegistry, now = Date.now()): DockRow[] {
	const active: DockRow[] = [];
	const finished = new Map<string, DockRow>();
	for (const run of registry.list()) {
		if (isActive(run.status)) active.push({ runId: run.runId, startedAt: run.startedAt, snapshot: registry.snapshot(run) });
		else if (run.endedAt !== undefined && now - run.endedAt < FINISHED_VISIBLE_MS) {
			finished.set(run.runId, { runId: run.runId, startedAt: run.startedAt, snapshot: registry.snapshot(run), endedAt: run.endedAt });
		}
	}
	// Runs restored from the session (after a reload) are not in memory; list the recent ones too.
	for (const entry of registry.history()) {
		if (finished.has(entry.runId) || now - entry.endedAt >= FINISHED_VISIBLE_MS) continue;
		finished.set(entry.runId, { runId: entry.runId, startedAt: entry.startedAt, snapshot: registry.snapshotEntry(entry), endedAt: entry.endedAt });
	}
	return [...active, ...[...finished.values()].sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0))];
}

/** The selection and the scroll window of the dock, shared by the editor and the list. */
export class DockState {
	/** The focused run; undefined while the prompt has the focus. */
	focusedId: string | undefined;
	/** First visible row: the top of the list without a selection, following it otherwise. */
	scroll = 0;

	get focused(): boolean {
		return this.focusedId !== undefined;
	}

	blur(): void {
		this.focusedId = undefined;
	}

	/** Focuses the first row. */
	focusFirst(rows: DockRow[]): void {
		if (rows[0]) this.focusedId = rows[0].runId;
	}

	/** Moves the selection by `delta` rows; off the top, back to the prompt. */
	move(delta: number, rows: DockRow[]): void {
		const index = rows.findIndex((row) => row.runId === this.focusedId);
		const next = index + delta;
		if (next < 0) this.blur();
		else if (rows[next]) this.focusedId = rows[next].runId;
	}

	/** Drops the selection when its run left the dock (finished long ago, reloaded). */
	validate(rows: DockRow[]): void {
		if (this.focusedId !== undefined && !rows.some((row) => row.runId === this.focusedId)) this.blur();
	}

	/** The first row of the window: the top without a selection; with one, it stays visible. At most VISIBLE_ROWS rows. */
	window(rowCount: number, focusedIndex: number): number {
		let start = 0;
		if (focusedIndex >= 0) {
			if (focusedIndex < this.scroll) start = focusedIndex;
			else if (focusedIndex >= this.scroll + VISIBLE_ROWS) start = focusedIndex - VISIBLE_ROWS + 1;
			else start = this.scroll;
		}
		this.scroll = start;
		return start;
	}
}

/** The list under the prompt. Renders nothing while there is nothing to list. */
export class AgentsDock implements Component {
	private timer: ReturnType<typeof setInterval>;

	constructor(
		private readonly registry: RunRegistry,
		private readonly state: DockState,
		private readonly theme: Theme,
		private readonly tui: TUI,
		private readonly open: (runId?: string) => void,
		private readonly hint: string,
	) {
		// Elapsed times tick; the dock requests its own frames, with or without other extensions.
		this.timer = setInterval(() => {
			if (dockRows(this.registry).length > 0) this.tui.requestRender();
		}, TICK_MS);
	}

	render(width: number): readonly string[] {
		const rows = dockRows(this.registry);
		if (rows.length === 0) return [];
		const th = this.theme;
		const focusedIndex = this.state.focusedId === undefined ? -1 : rows.findIndex((row) => row.runId === this.state.focusedId);
		const start = this.state.window(rows.length, focusedIndex);
		const visible = rows.slice(start, start + VISIBLE_ROWS);
		const above = start;
		const below = rows.length - start - visible.length;
		return visible.map((row, index) => {
			const focused = index === focusedIndex - start;
			const snapshot = row.snapshot;
			const head = `${glyph(snapshot.status, th)} ${focused ? th.fg("accent", th.bold(row.runId)) : th.fg("muted", row.runId)}`;
			const body = `${focused ? th.fg("accent", "▸ ") : "  "}${head} ${th.fg("dim", statusText(snapshot))}`;
			let hint: string | undefined;
			if (index === 0) hint = above > 0 ? `↑ ${above}` : focusedIndex === -1 ? this.hint : "↑↓ move · enter open · esc prompt";
			if (index === visible.length - 1 && below > 0) hint = `${below} more ↓`;
			const line = hint ? withRightHint(body, th.fg("dim", hint), width) : body;
			return truncateToWidth(line, width);
		});
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type !== "click" || event.button !== "left") return undefined;
		const rows = dockRows(this.registry);
		const index = this.state.window(rows.length, -1) + event.y;
		this.open(rows[index]?.runId);
		return { handled: true };
	}

	invalidate(): void {}

	dispose(): void {
		clearInterval(this.timer);
	}
}

/** `12s · read src/a.ts`, `queued, 1 ahead`, `done · 20s · 3 tools`, `failed · 3s: …`. */
function statusText(snapshot: RunSnapshot): string {
	if (snapshot.active) {
		return snapshot.status === "queued" ? snapshot.activity : `${formatDuration(snapshot.elapsedMs)} · ${snapshot.activity}`;
	}
	const stats = [snapshot.tools ? `${snapshot.tools} ${snapshot.tools === 1 ? "tool" : "tools"}${snapshot.toolErrors ? ` (${snapshot.toolErrors} failed)` : ""}` : "", formatUsage(snapshot.usage)]
		.filter(Boolean)
		.join(" · ");
	switch (snapshot.status) {
		case "done":
			return `done ${formatDuration(snapshot.elapsedMs)}${stats ? ` · ${stats}` : ""}`;
		case "failed":
			return `failed ${formatDuration(snapshot.elapsedMs)}${snapshot.error ? `: ${snapshot.error}` : ""}`;
		default:
			return `stopped ${formatDuration(snapshot.elapsedMs)}`;
	}
}

/** Puts `hint` at the right edge of `line` when both fit. */
export function withRightHint(line: string, hint: string, width: number): string {
	const gap = width - visibleWidth(line) - visibleWidth(hint);
	return gap >= 2 ? `${line}${" ".repeat(gap)}${hint}` : line;
}

export interface DockEditorDeps {
	state: DockState;
	rows: () => DockRow[];
	/** Opens the panel on a run. */
	open: (runId: string) => void;
}

/**
 * The prompt editor that hands ↓ to the dock and speaks for it while it has the focus.
 * Everything else is the stock editor (CustomEditor: app keybindings, extension shortcuts).
 */
export class DockEditor extends CustomEditor {
	private browsing = false;
	/** CustomEditor keeps its keybindings private; the same manager, kept for matching. */
	private readonly kb: KeybindingsManager;

	constructor(
		tui: TUI,
		theme: EditorTheme,
		keybindings: KeybindingsManager,
		private readonly deps: DockEditorDeps,
	) {
		super(tui, theme, keybindings);
		this.kb = keybindings;
	}

	handleInput(data: string): void {
		const kb = this.kb;
		const state = this.deps.state;
		const rows = this.deps.rows();
		state.validate(rows);
		const up = kb.matches(data, "tui.editor.cursorUp");
		const down = kb.matches(data, "tui.editor.cursorDown");
		if (state.focused) {
			if (up) return this.move(-1, rows);
			if (down) return this.move(1, rows);
			if (kb.matches(data, "tui.input.submit")) {
				const runId = state.focusedId;
				state.blur();
				this.changed();
				if (runId) this.deps.open(runId);
				return;
			}
			if (kb.matches(data, "tui.select.cancel")) {
				state.blur();
				this.changed();
				return;
			}
			// Any other key belongs in the prompt.
			state.blur();
			this.changed();
			super.handleInput(data);
			return;
		}
		if (up) {
			// ↑ on the first line recalls a prompt from history; ↓ then walks history back, not into the dock.
			const before = this.getText();
			super.handleInput(data);
			this.browsing = this.browsing || this.getText() !== before;
			return;
		}
		if (down) {
			if (rows.length > 0 && this.downIsFree()) {
				state.focusFirst(rows);
				this.changed();
				return;
			}
			super.handleInput(data);
			if (this.getText() === "") this.browsing = false;
			return;
		}
		this.browsing = false;
		super.handleInput(data);
	}

	/** Whether the editor would do nothing useful with ↓: last line, no autocomplete, not in history. */
	private downIsFree(): boolean {
		if (this.browsing || this.isShowingAutocomplete()) return false;
		return this.getCursor().line >= this.getLines().length - 1;
	}

	private move(delta: number, rows: DockRow[]): void {
		this.deps.state.move(delta, rows);
		this.changed();
	}

	private changed(): void {
		this.tui.requestRender();
	}
}
