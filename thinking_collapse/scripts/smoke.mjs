#!/usr/bin/env node
/**
 * Smoke test for thinking-collapse.
 *
 * Loads the extension the way pi does (jiti with pi's module mapping) and drives it through a fake
 * session: a run with thinking and three tool calls, then the tool renderer in each state.
 *
 *   node scripts/smoke.mjs
 *
 * Set PI_PACKAGE_DIR when pi is installed elsewhere than the Homebrew global prefix.
 */
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import path from "node:path";

const PI_DIR = process.env.PI_PACKAGE_DIR ?? "/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent";
const PACKAGE_DIR = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const EXTENSION = path.join(PACKAGE_DIR, "extensions", "thinking-collapse", "index.ts");

const require = createRequire(path.join(PI_DIR, "package.json"));
const { createJiti } = require("jiti");
const jiti = createJiti(import.meta.url, {
	alias: {
		"@earendil-works/pi-coding-agent": path.join(PI_DIR, "dist", "index.js"),
		"@earendil-works/pi-tui": path.join(PI_DIR, "node_modules", "@earendil-works", "pi-tui", "dist", "index.js"),
	},
});
const tui = await import(pathToFileURL(path.join(PI_DIR, "node_modules", "@earendil-works", "pi-tui", "dist", "index.js")).href);
const extension = (await jiti.import(pathToFileURL(EXTENSION).href)).default;

// --- fake pi, context and clock -------------------------------------------------------------------------
let now = 1_700_000_000_000;
Date.now = () => now;

const handlers = new Map();
const toolRenderers = [];
const entryRenderers = new Map();
const appended = [];
const pi = {
	on(event, handler) {
		handlers.set(event, handler);
	},
	registerToolRenderer(resolver) {
		toolRenderers.push(resolver);
	},
	registerEntryRenderer(type, renderer) {
		entryRenderers.set(type, renderer);
	},
	registerCommand() {},
	appendEntry(type, data) {
		appended.push({ type, data });
	},
};

const theme = { fg: (_color, text) => text, bg: (_color, text) => text, bold: (text) => text, italic: (text) => text };
let footer;
let terminalInput;
let toolsExpanded = false;
let branch = [];
const ctx = {
	mode: "tui",
	sessionManager: { getBranch: () => branch },
	ui: {
		theme,
		setStatus: (_key, text) => {
			footer = text;
		},
		setHiddenThinkingLabel() {},
		onTerminalInput: (handler) => {
			terminalInput = handler;
			return () => {
				terminalInput = undefined;
			};
		},
		setToolsExpanded: (value) => {
			toolsExpanded = value;
		},
		getToolsExpanded: () => toolsExpanded,
	},
};
const fire = (type, payload = {}) => handlers.get(type)?.({ type, ...payload }, ctx);
const seconds = (s) => {
	now += s * 1000;
};
const options = {
	expanded: false,
	keyText: (id) => ({ "app.thinking.toggle": "ctrl+t", "app.tools.expand": "ctrl+o" })[id] ?? "",
	keyHint: (id, description) => `${options.keyText(id)} ${description}`,
};
const plain = (lines) => lines.join("\n").replace(/\x1b\[[0-9;]*m/g, "");
const renderEntry = (entry) => {
	const component = entryRenderers.get(entry.customType)?.(entry, options, theme);
	return component ? plain(component.render(100)) : undefined;
};

let failed = 0;
const check = (name, ok, detail) => {
	if (!ok) failed++;
	console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || detail === undefined ? "" : `\n      got: ${JSON.stringify(detail)}`}`);
};

// --- a run -----------------------------------------------------------------------------------------------
extension(pi);
fire("session_start");
fire("agent_start");
const marker = appended[0];
check("marker entry appended at agent_start", marker?.type === "thinking-collapse/run" && !!marker.data.runId, marker);

fire("turn_start");
fire("message_update", { message: { role: "assistant" }, assistantMessageEvent: { type: "thinking_start" } });
seconds(10);
fire("message_update", { message: { role: "assistant" }, assistantMessageEvent: { type: "thinking_delta", delta: "…" } });
const live = renderEntry({ customType: marker.type, data: marker.data });
check(
	"live line while thinking",
	live.startsWith("● Thinking 10s") && live.endsWith("ctrl+t thinking · ctrl+o steps"),
	live,
);

seconds(5);
fire("message_update", { message: { role: "assistant" }, assistantMessageEvent: { type: "text_delta", delta: "…" } });
fire("message_end", { message: { role: "assistant" } });
fire("tool_execution_start", { toolName: "read", args: { path: "/tmp/src/a.ts" } });
seconds(2);
fire("tool_execution_end", { toolName: "read", isError: false, durationMs: 2000 });
fire("tool_execution_start", { toolName: "bash", args: { command: "npm test" } });
const duringTool = renderEntry({ customType: marker.type, data: marker.data });
check(
	"live line during a tool",
	duringTool.startsWith("● $ npm test · 17s · 2 tools (bash, read)") && duringTool.endsWith("ctrl+t thinking · ctrl+o steps"),
	duringTool,
);
check("footer shows elapsed time", footer === "● 17s · 2 tools", footer);

seconds(30);
fire("tool_execution_end", { toolName: "bash", isError: true, durationMs: 30000 });
fire("tool_execution_start", { toolName: "mcp__srv__lookup", args: { q: "x" } });
fire("tool_execution_end", { toolName: "mcp__srv__lookup", isError: false });
seconds(3);
fire("agent_settled", { aborted: false });

const summary = appended[1];
check("summary entry appended at agent_settled", summary?.type === "thinking-collapse/summary", summary);
check("summary entry is never rendered", renderEntry({ customType: summary.type, data: summary.data }) === undefined);
const stats = summary.data;
check(
	"stats: thinking 15s, 3 tools, 1 error, wall 50s",
	stats.thinkingMs === 15000 && stats.tools === 3 && stats.toolErrors === 1 && stats.toolMs === 32000 && stats.endedAt - stats.startedAt === 50000,
	stats,
);
const final = renderEntry({ customType: marker.type, data: marker.data });
check(
	"final line (hint on its own line when the body is long)",
	final === "✻ Worked for 50s · thought 15s · 3 tools (bash, srv/lookup, read) · 1 failed\n  ctrl+t thinking · ctrl+o steps",
	final,
);
check("footer cleared after settle", footer === undefined, footer);

// narrow terminal: the hint moves to its own line
{
	const component = entryRenderers.get(marker.type)({ customType: marker.type, data: marker.data }, options, theme);
	const lines = component.render(60);
	check("hint wraps to a second line when narrow", lines.length === 2 && plain([lines[1]]).startsWith("  ctrl+t thinking"), plain(lines));
}

// --- tool renderer ---------------------------------------------------------------------------------------
const [resolve] = toolRenderers;
const base = {
	renderCall: () => new tui.Text("read src/a.ts", 0, 0),
	renderResult: () => new tui.Text("output", 0, 0),
};
const renderContext = (overrides = {}) => ({
	args: {},
	state: {},
	invalidate() {},
	lastComponent: undefined,
	cwd: "/tmp",
	executionStarted: true,
	argsComplete: true,
	isPartial: false,
	expanded: false,
	showImages: true,
	isError: false,
	durationMs: 1,
	outputPad: 1,
	keyText: options.keyText,
	keyHint: options.keyHint,
	...overrides,
});

const collapsed = resolve("read", () => base);
check("collapsed: shell is self (so the row can vanish)", collapsed.renderShell === "self");
check("collapsed: call renders nothing", collapsed.renderCall({}, theme, renderContext()).render(80).length === 0);
check("collapsed: result renders nothing", collapsed.renderResult({ content: [{ type: "text", text: "output" }] }, { expanded: false, isPartial: false }, theme, renderContext()).render(80).length === 0);

const failedContext = renderContext({ isError: true });
const failedCall = collapsed.renderCall({}, theme, failedContext);
const failedResult = collapsed.renderResult({ content: [{ type: "text", text: "boom" }] }, { expanded: false, isPartial: false }, theme, renderContext({ isError: true, state: failedContext.state }));
check(
	"collapsed: a failed tool stays visible",
	plain(failedCall.render(80)).includes("read src/a.ts") && plain(failedCall.render(80)).includes("output"),
	plain(failedCall.render(80)),
);

const expandedContext = renderContext({ expanded: true });
const expandedCall = collapsed.renderCall({}, theme, expandedContext);
const expandedResult = collapsed.renderResult({ content: [{ type: "text", text: "output" }] }, { expanded: true, isPartial: false }, theme, renderContext({ expanded: true, state: expandedContext.state }));
const expandedLines = plain(expandedCall.render(80));
check("expanded: call and result share one framed box", expandedLines.includes("read src/a.ts") && expandedLines.includes("output") && expandedResult.render(80).length === 0, expandedLines);
check("expanded: box has pi's vertical padding", expandedCall.render(80).length === 4, expandedCall.render(80));

const fallback = resolve("unknown_tool", () => undefined);
// A collapsed row only renders when the tool failed, so that is where the collapsed fallback shows.
const fallbackContext = renderContext({ isError: true });
const fallbackCall = fallback.renderCall({ path: "a.ts", limit: 3 }, theme, fallbackContext);
fallback.renderResult({ content: [{ type: "text", text: Array.from({ length: 12 }, (_, i) => `l${i}`).join("\n") }] }, { expanded: false, isPartial: false }, theme, renderContext({ isError: true, state: fallbackContext.state }));
const fallbackLines = plain(fallbackCall.render(80));
check("fallback (failed, collapsed): header with arguments and a ten-line preview", fallbackLines.includes("unknown_tool path=\"a.ts\" limit=3") && fallbackLines.includes("l9") && !fallbackLines.includes("l10") && fallbackLines.includes("2 more lines"), fallbackLines);

const selfBase = { renderShell: "self", renderCall: () => new tui.Text("self framed", 0, 0) };
const passthrough = resolve("self_tool", () => selfBase);
const selfFramed = plain(passthrough.renderCall({}, theme, renderContext({ expanded: true })).render(80)).trim();
check("expanded: a self-framed tool keeps its own framing", selfFramed === "self framed", selfFramed);
check("collapsed: a self-framed tool is hidden too", passthrough.renderCall({}, theme, renderContext()).render(80).length === 0);

// --- Ctrl and Alt on the Russian layout ------------------------------------------------------------------
// iTerm2 and other terminals without the Kitty protocol report Ctrl+T as the layout's character.
const forward = (sequence) => terminalInput?.(sequence)?.data;
check("pi alone drops ctrl+t reported as Cyrillic е", tui.matchesKey("\x1b[27;5;1077~", "ctrl+t") === false);
check(
	"ctrl+t on the Russian layout is forwarded as ctrl+t",
	forward("\x1b[27;5;1077~") === "\x1b[27;5;116~" && tui.matchesKey("\x1b[27;5;116~", "ctrl+t"),
	forward("\x1b[27;5;1077~"),
);
check("ctrl+o on the Russian layout", tui.matchesKey(forward("\x1b[27;5;1097~") ?? "", "ctrl+o"), forward("\x1b[27;5;1097~"));
check("ctrl+c on the Russian layout", tui.matchesKey(forward("\x1b[27;5;1089~") ?? "", "ctrl+c"), forward("\x1b[27;5;1089~"));
check("alt+f (word jump) on the Russian layout", tui.matchesKey(forward("\x1b[27;3;1072~") ?? "", "alt+f"), forward("\x1b[27;3;1072~"));
check("Kitty form without base layout is repaired too", forward("\x1b[1077;5u") === "\x1b[116;5u", forward("\x1b[1077;5u"));
check("Latin keys pass through untouched", forward("\x1b[27;5;116~") === undefined && forward("\x14") === undefined);
check(
	"typing is never touched",
	forward("е") === undefined && forward("\x1b[27;2;1045~") === undefined && forward("\x1b[1077;1u") === undefined,
);
check("pasted text passes through untouched", forward("\x1b[200~\x1b[27;5;1077~\x1b[201~") === undefined);

// --- restore after reload --------------------------------------------------------------------------------
const toolResult = (toolName, isError = false) => ({ type: "message", timestamp: new Date(now).toISOString(), message: { role: "toolResult", toolName, isError, content: [] } });
const user = () => ({ type: "message", timestamp: new Date(now).toISOString(), message: { role: "user", content: "q" } });
const orphan = { type: "custom", timestamp: new Date(now).toISOString(), customType: "thinking-collapse/run", data: { runId: "orphan", startedAt: now } };
branch = [
	{ type: "custom", timestamp: "", customType: marker.type, data: marker.data },
	{ type: "custom", timestamp: "", customType: summary.type, data: summary.data },
	user(),
	orphan,
	toolResult("edit"),
	toolResult("grep", true),
	user(),
];
fire("session_start");
const restored = renderEntry({ customType: marker.type, data: marker.data });
check("restore: finished run renders from its summary entry", restored.startsWith("✻ Worked for 50s · thought 15s"), restored);
const reconstructed = renderEntry({ customType: orphan.customType, data: orphan.data });
check("restore: run without summary is reconstructed, thinking omitted", reconstructed.startsWith("✻ Worked for 0s · 2 tools (edit, grep) · 1 failed"), reconstructed);
check("restore: unknown run renders nothing", renderEntry({ customType: orphan.customType, data: { runId: "missing" } }) === undefined);

console.log(failed === 0 ? "\nAll checks passed." : `\n${failed} check(s) failed.`);
process.exit(failed === 0 ? 0 : 1);
