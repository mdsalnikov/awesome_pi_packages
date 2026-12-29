#!/usr/bin/env node
/**
 * Smoke test for subagents.
 *
 * Loads the extension the way pi does (jiti with pi's module mapping) and drives it through a fake
 * session. Children are a fake `pi --mode rpc` (scripts/fake-pi.mjs), so no model is needed.
 *
 *   node scripts/smoke.mjs
 *
 * Set PI_PACKAGE_DIR when pi is installed elsewhere than the Homebrew global prefix.
 */
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const PI_DIR = process.env.PI_PACKAGE_DIR ?? "/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent";
const PACKAGE_DIR = join(import.meta.dirname, "..");
const EXTENSION = join(PACKAGE_DIR, "extensions", "subagents", "index.ts");

// --- sandbox -----------------------------------------------------------------------------------------
const sandbox = join(tmpdir(), `pi-subagents-smoke-${process.pid}`);
const agentDir = join(sandbox, "agent");
mkdirSync(join(agentDir, "agents"), { recursive: true });
mkdirSync(join(sandbox, "project", ".pi", "agents"), { recursive: true });
writeFileSync(
	join(agentDir, "agents", "helper.md"),
	"---\nname: helper\ndescription: User-level helper for the smoke test\ntools: read\n---\nYou are a helper.\n",
);
writeFileSync(
	join(sandbox, "project", ".pi", "agents", "reviewer.md"),
	"---\nname: reviewer\ndescription: Project reviewer that overrides the builtin\n---\nProject review prompt.\n",
);
const fakeLog = join(sandbox, "fake-pi.log");
writeFileSync(fakeLog, "");
const wrapper = join(sandbox, "pi-fake");
writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${join(PACKAGE_DIR, "scripts", "fake-pi.mjs")}" "$@"\n`);
chmodSync(wrapper, 0o755);

process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PI_SUBAGENTS_PI = wrapper;
process.env.FAKE_PI_LOG = fakeLog;
process.env.FAKE_PI_SCENARIO = "default";
delete process.env.PI_SUBAGENTS_DEPTH;

const require = createRequire(join(PI_DIR, "package.json"));
const { createJiti } = require("jiti");
const jiti = createJiti(import.meta.url, {
	alias: {
		"@earendil-works/pi-coding-agent": join(PI_DIR, "dist", "index.js"),
		"@earendil-works/pi-tui": join(PI_DIR, "node_modules", "@earendil-works", "pi-tui", "dist", "index.js"),
		typebox: require.resolve("typebox"),
	},
});
const tui = await import(pathToFileURL(join(PI_DIR, "node_modules", "@earendil-works", "pi-tui", "dist", "index.js")).href);
const extension = (await jiti.import(pathToFileURL(EXTENSION).href)).default;
const { AgentsDock, DockEditor, dockRows, FINISHED_VISIBLE_MS, VISIBLE_ROWS } = await jiti.import(pathToFileURL(join(PACKAGE_DIR, "extensions", "subagents", "dock.ts")).href);

// --- fake pi, context and UI ---------------------------------------------------------------------------
const handlers = new Map();
const tools = new Map();
const shortcuts = new Map();
const commands = new Map();
const messageRenderers = new Map();
const appended = [];
const usageRecords = [];
const sentMessages = [];
const sentUserMessages = [];
const notices = [];
let widget;
let editorFactory;
let customOptions;
let panel;
let renders = 0;
/** What ctx.isIdle() answers: the wake path only fires while the parent is free. */
let idle = false;
/** The editor text and the queue depth the send-now key sees. */
let editorText = "";
let pendingCount = 0;

const pi = {
	on(event, handler) {
		handlers.set(event, handler);
	},
	registerTool(definition) {
		tools.set(definition.name, definition);
	},
	registerShortcut(shortcut, options) {
		shortcuts.set(shortcut, options);
	},
	registerCommand(name, options) {
		commands.set(name, options);
	},
	registerMessageRenderer(type, renderer) {
		messageRenderers.set(type, renderer);
	},
	appendEntry(customType, data) {
		// Stored the way session entries look, so a reload can restore from them.
		appended.push({ type: "custom", customType, data });
	},
	appendUsage(record) {
		usageRecords.push(record);
	},
	sendMessage(message, options) {
		sentMessages.push({ message, options });
	},
	sendUserMessage(content, options) {
		sentUserMessages.push({ content, options });
	},
	getActiveTools: () => ["read", "bash", "edit", "write", "subagent", "subagent_wait"],
};

const theme = {
	fg: (_color, text) => text,
	bg: (_color, text) => text,
	bold: (text) => text,
	italic: (text) => text,
};
const KEYS = {
	"tui.editor.cursorUp": "up",
	"tui.editor.cursorDown": "down",
	"tui.select.up": "up",
	"tui.select.down": "down",
	"tui.select.pageUp": "pageup",
	"tui.select.pageDown": "pagedown",
	"tui.select.confirm": "enter",
	"tui.select.cancel": "escape",
	"tui.input.submit": "enter",
	"app.thinking.toggle": "ctrl+t",
	"app.tools.expand": "ctrl+o",
	"app.message.followUp": "alt+enter",
};
const keybindings = {
	matches: (data, id) => tui.matchesKey(data, KEYS[id] ?? id),
	getKeys: (id) => (KEYS[id] ? [KEYS[id]] : []),
};
const fakeTui = { terminal: { rows: 30, columns: 100 }, requestRender: () => void renders++ };

let branch = [];
const ui = {
	theme,
	notify: (message, type) => notices.push({ message, type }),
	setWidget(key, factory, options) {
		widget = factory ? { key, factory, options } : undefined;
	},
	getEditorText: () => editorText,
	setEditorText(text) {
		editorText = text;
	},
	setEditorComponent(factory) {
		editorFactory = factory;
	},
	getEditorComponent: () => editorFactory,
	custom(factory, options) {
		customOptions = options;
		return new Promise((resolve) => {
			const done = (value) => {
				panel = undefined;
				resolve(value);
			};
			const component = factory(fakeTui, theme, keybindings, done);
			panel = { component, done };
		});
	},
};
const ctx = {
	mode: "tui",
	cwd: join(sandbox, "project"),
	sessionManager: { getBranch: () => branch },
	ui,
	model: { provider: "fake", id: "parent-1" },
	thinkingLevel: "high",
	isProjectTrusted: () => true,
	hasUI: true,
	isIdle: () => idle,
	hasPendingMessages: () => pendingCount > 0,
};
const fire = async (type, payload = {}) => handlers.get(type)?.({ type, ...payload }, ctx);
const key = (name) => ({ up: "\x1b[A", down: "\x1b[B", enter: "\r", escape: "\x1b", "ctrl+t": "\x14", "ctrl+o": "\x0f", pageup: "\x1b[5~", pagedown: "\x1b[6~" })[name];
const press = (name) => panel?.component.handleInput(typeof name === "string" && name.length === 1 ? name : key(name));
const type = (text) => [...text].forEach((ch) => panel?.component.handleInput(ch));
const plain = (lines) => (Array.isArray(lines) ? lines.join("\n") : lines).replace(/\x1b\[[0-9;]*m/g, "");
const renderPanel = (width = 90) => plain(panel.component.render(width));
const renderWidget = (width = 100) => (widget ? plain(widget.factory(fakeTui, theme).render(width)) : "");
/** Rows of the live dock as the widget sees them (a throwaway component, disposed at once). */
const dockRowsFor = (now) => {
	const component = widget.factory(fakeTui, theme);
	const rows = dockRows(component.registry, now);
	component.dispose();
	return rows;
};
const renderTool = (name, slot, args, result, options = {}) => {
	const tool = tools.get(name);
	const context = { args, state: {}, invalidate() {}, lastComponent: undefined, cwd: ctx.cwd, executionStarted: true, argsComplete: true, isPartial: false, expanded: false, showImages: true, isError: false, outputPad: 1, keyText: (id) => KEYS[id] ?? "", keyHint: (id, d) => `${KEYS[id] ?? ""} ${d}`, ...options };
	return plain((slot === "call" ? tool.renderCall(args, theme, context) : tool.renderResult(result, { expanded: options.expanded, isPartial: options.isPartial }, theme, context)).render(90));
};
const run = (name, params, options = {}) => {
	const updates = [];
	const controller = new AbortController();
	const result = tools.get(name).execute("call", params, options.signal ?? controller.signal, (u) => updates.push(u), ctx);
	return { result, updates, controller };
};
const waitFor = async (condition, timeout = 10_000) => {
	const start = Date.now();
	while (!(await condition())) {
		if (Date.now() - start > timeout) {
			console.error(log().split("\n").slice(-12).join("\n"));
			throw new Error("timeout waiting for condition");
		}
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
};
const log = () => readFileSync(fakeLog, "utf8");
/** Args of the n-th (0-based) child start. */
const startArgs = (n) => JSON.parse(log().split("\n").filter((l) => l.startsWith("start "))[n].replace(/^start /, "").replace(/ depth=\d+$/, ""));
const entries = (customType) => appended.filter((e) => e.customType === customType);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** A user-turn start: returns the handler result and mutates `sections` in place. */
const fireBefore = async () => {
	const event = { type: "before_agent_start", messageType: "user", prompt: "hi", systemPrompt: "", systemPromptOptions: { sections: { existing: "x" } } };
	const result = await handlers.get("before_agent_start")(event, ctx);
	return { result, sections: event.systemPromptOptions.sections };
};

setTimeout(() => {
	console.error(`\nsmoke test timed out; log tail:\n${readFileSync(fakeLog, "utf8").split("\n").slice(-8).join("\n")}`);
	process.exit(2);
}, 120_000).unref();

let failed = 0;
const check = (name, ok, detail) => {
	if (!ok) failed++;
	console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || detail === undefined ? "" : `\n      got: ${JSON.stringify(detail)}`}`);
};

try {
	console.log("\n-- registration");
	extension(pi);
	check("registers four tools", ["subagent", "subagent_send", "subagent_wait", "subagent_stop"].every((n) => tools.has(n)) && tools.size === 4, [...tools.keys()]);
	check("registers ctrl+shift+a, ctrl+shift+m (send now) and /agents", shortcuts.has("ctrl+shift+a") && shortcuts.has("ctrl+shift+m") && commands.has("agents"));
	check("send now never swallows Enter, Tab or Backspace: pi reads their raw bytes as ctrl+m, ctrl+i and ctrl+h", !["\r", "\t", "\x7f"].some((raw) => tui.matchesKey(raw, "ctrl+shift+m")) && tui.matchesKey("\x1b[109;6u", "ctrl+shift+m") && tui.matchesKey("\r", "ctrl+m"));
	check("send now key is free in pi (no built-in binding to conflict with)", !["ctrl+a","ctrl+b","ctrl+c","ctrl+d","ctrl+e","ctrl+f","ctrl+g","ctrl+h","ctrl+i","ctrl+j","ctrl+k","ctrl+l","ctrl+m","ctrl+n","ctrl+o","ctrl+p","ctrl+q","ctrl+r","ctrl+s","ctrl+t","ctrl+u","ctrl+v","ctrl+w","ctrl+x","ctrl+y","ctrl+z","ctrl+shift+f","ctrl+shift+g"].includes("ctrl+shift+m"));
	{
		process.env.PI_SUBAGENTS_SEND_NOW_KEY = "alt+m";
		shortcuts.clear();
		extension(pi);
		check("send now key can be overridden with PI_SUBAGENTS_SEND_NOW_KEY", shortcuts.has("alt+m") && !shortcuts.has("ctrl+shift+m"), [...shortcuts.keys()]);
		delete process.env.PI_SUBAGENTS_SEND_NOW_KEY;
		shortcuts.clear();
		extension(pi); // back to the default key; nothing has run yet, so the fresh registry is harmless
		check("by default it is ctrl+shift+m", shortcuts.has("ctrl+shift+m") && !shortcuts.has("alt+m"), [...shortcuts.keys()]);
	}
	check("tool description lists the roster", /scout:/.test(tools.get("subagent").description) && /helper:/.test(tools.get("subagent").description), tools.get("subagent").description);
	check("children get guidelines on delegating", tools.get("subagent").promptGuidelines.some((g) => /atomic/.test(g)));

	console.log("\n-- depth guard");
	{
		process.env.PI_SUBAGENTS_DEPTH = "1";
		const before = handlers.size;
		extension(pi);
		check("a child process registers nothing", handlers.size === before && tools.size === 4);
		delete process.env.PI_SUBAGENTS_DEPTH;
	}

	console.log("\n-- session start, system prompt section");
	check("no automatic interruption is hooked: a queued message alone never ends a wait", !handlers.has("input"));
	await fire("session_start");
	check("the dock sits under the prompt and is empty while nothing runs", widget?.options?.placement === "belowEditor" && renderWidget() === "", renderWidget());
	check("the prompt editor is replaced with the one that hands ↓ to the dock, once per runtime", typeof editorFactory === "function" && editorFactory(fakeTui, theme, keybindings) instanceof DockEditor);
	await fire("session_start");
	check("a second session start does not wrap the editor again", editorFactory(fakeTui, theme, keybindings) instanceof DockEditor && handlers.has("session_start"));
	{
		const { result, sections } = await fireBefore();
		check(
			"system prompt gets a <subagents> section with guidance and the roster, keeping other sections",
			sections.existing === "x" && /prefer a subagent over doing it yourself/.test(sections.subagents ?? "") && /atomic/.test(sections.subagents ?? "") && /\/agents/.test(sections.subagents ?? "") && /scout:/.test(sections.subagents ?? "") && /helper:/.test(sections.subagents ?? ""),
			sections.subagents?.slice(0, 300),
		);
		check("no delivery message when nothing is pending", result === undefined, result);
	}

	console.log("\n-- blocking launch (the default)");
	process.env.FAKE_PI_SCENARIO = "default";
	{
		const { result, updates } = run("subagent", { agent: "scout", task: "Find the auth code" });
		await waitFor(() => widget !== undefined && /^start /m.test(log()));
		const launchArgs = startArgs(0);
		check("child: rpc mode, session dir, tools from the agent, inherited model and thinking, system prompt", launchArgs.includes("--mode") && launchArgs[launchArgs.indexOf("--mode") + 1] === "rpc" && launchArgs.includes("--session-dir") && launchArgs[launchArgs.indexOf("--tools") + 1] === "read,grep,find,ls" && launchArgs[launchArgs.indexOf("--model") + 1] === "fake/parent-1" && launchArgs[launchArgs.indexOf("--thinking") + 1] === "high" && /You are a subagent named "scout"/.test(launchArgs[launchArgs.indexOf("--append-system-prompt") + 1]), launchArgs);
		check("child runs with PI_SUBAGENTS_DEPTH=1", /depth=1/.test(log().split("\n")[0]));
		await waitFor(async () => updates.length > 0 && (await result) !== undefined);
		const res = await result;
		check("blocking launch returns the final text", res.isError !== true && /scout-1: completed in/.test(res.content[0].text) && /Final answer: 42/.test(res.content[0].text), res.content[0].text);
		check("usage is accounted to the parent", res.usage?.totalTokens === 350, res.usage);
		check("run entry appended, no separate usage record (the tool carries it)", entries("subagents/run").length === 1 && entries("subagents/run")[0].data.runId === "scout-1" && entries("subagents/run")[0].data.status === "done" && usageRecords.length === 0, entries("subagents/run"));
		check("live updates while waiting", updates.some((u) => /waiting: 0\/1 done/.test(u.content[0].text)), updates[0]?.content[0].text);
		check("a finished run stays listed under the prompt with its outcome", /✓ scout-1 done \d+s · 1 tool/.test(renderWidget()) && !/↓ agents/.test(renderWidget()) === false, renderWidget());
		const rendered = tools.get("subagent").renderResult;
		check("tool row: result", /✓ scout-1 · done .+ · 1 tool/.test(renderTool("subagent", "result", {}, res)) && /Final answer: 42/.test(renderTool("subagent", "result", {}, res)), renderTool("subagent", "result", {}, res));
		check("tool row: call", /subagent scout · "Find the auth code"/.test(renderTool("subagent", "call", { agent: "scout", task: "Find the auth code" })));
	}

	console.log("\n-- background launch, wait, steer");
	process.env.FAKE_PI_SCENARIO = "slow";
	let scout2;
	{
		const { result } = run("subagent", { agent: "general", task: "Explore the repo", wait: false });
		scout2 = (await result).details.runs[0];
		check("background launch returns at once with the run id", scout2.runId === "general-2" && scout2.active && scout2.status === "running", scout2);
		await waitFor(() => log().split("\n").filter((l) => l.startsWith("start ")).length >= 2);
		const launchArgs = startArgs(1);
		check("general inherits the parent's tools (minus our own)", launchArgs[launchArgs.indexOf("--tools") + 1] === "read,bash,edit,write", launchArgs);
		await waitFor(() => /read src\/a\.ts/.test(renderWidget()));
		check("the dock lists the running subagent above the finished one, with the hint", /● general-2 \d+s · read src\/a\.ts/.test(renderWidget()) && renderWidget().indexOf("general-2") < renderWidget().indexOf("scout-1") && /↓ agents · ctrl\+shift\+m send now/.test(renderWidget()), renderWidget());

		const quick = run("subagent_wait", { timeoutMs: 100 });
		const waited = await quick.result;
		check("wait with a timeout reports what the subagent is doing", /general-2: still running \(.+\), now read src\/a\.ts/.test(waited.content[0].text), waited.content[0].text);
		check("the usage seen so far travels with the poll", waited.usage?.totalTokens === 120, waited.usage);

		await waitFor(() => /read src\/a\.ts/.test(renderWidget()));
		const steered = await run("subagent_send", { runIds: ["general-2"], message: "Skip the tests", mode: "steer" }).result;
		check("send steers a running subagent", /→ general-2: steer queued, delivered after its current tool batch\. Now: read src\/a\.ts/.test(steered.content[0].text), steered.content[0].text);
		await waitFor(() => /delivered steer/.test(log()));
		const unknown = await run("subagent_send", { runIds: ["nope-9"], message: "hi" }).result;
		check("send to an unknown run is an error that lists the known ids", unknown.isError === true && /Known run ids: .+general-2/.test(unknown.content[0].text), unknown.content[0].text);

		const collected = await run("subagent_wait", {}).result;
		check("wait collects the result and mentions the steer", /general-2: completed in/.test(collected.content[0].text) && /Final answer: 42/.test(collected.content[0].text), collected.content[0].text);
		check("usage is counted exactly once: 120 with the poll, the other 230 at finish, nothing more with the wait", collected.usage === undefined && usageRecords.length === 1 && usageRecords[0].note === "general-2" && usageRecords[0].usage.totalTokens === 230, { inTool: collected.usage, records: usageRecords });
		check("tool row: wait result", /✓ general-2 · done/.test(renderTool("subagent_wait", "result", {}, collected)), renderTool("subagent_wait", "result", {}, collected));
	}

	console.log("\n-- delivery");
	{
		check("a result collected by subagent_wait is not delivered twice", (await fireBefore()).result === undefined && entries("subagents/delivered").some((e) => e.data.runId === "general-2"));
		process.env.FAKE_PI_SCENARIO = "text-only";
		const { result } = run("subagent", { agent: "helper", task: "Quiet one", wait: false });
		const quietId = (await result).details.runs[0].runId;
		await waitFor(() => entries("subagents/run").some((e) => e.data.runId === quietId));
		const { result: delivered } = await fireBefore();
		check("an uncollected background result is delivered at the next user turn", delivered?.message?.customType === "subagents/results" && /Background subagents finished/.test(delivered.message.content) && new RegExp(`### ${quietId} \\(helper\\) — completed`).test(delivered.message.content), delivered);
		check("delivery is recorded in the session", entries("subagents/delivered").some((e) => e.data.runId === quietId));
		const again = await fireBefore();
		check("nothing is delivered twice", again.result === undefined, again.result);
		const custom = messageRenderers.get("subagents/results");
		const long = `${delivered.message.content}\n${Array.from({ length: 12 }, (_, i) => `line ${i}`).join("\n")}`;
		const renderMessage = (content, expanded) => plain(custom({ customType: "subagents/results", content, details: {} }, { expanded, outputPad: 1, keyHint: (id, d) => `${KEYS[id]} ${d}`, keyText: (id) => KEYS[id] }, theme).render(90));
		const collapsed = renderMessage(long, false);
		const expanded = renderMessage(long, true);
		check("results message renders compactly until expanded", /Background subagents finished/.test(collapsed) && /more lines \(ctrl\+o to expand\)/.test(collapsed) && !collapsed.includes("line 11") && expanded.includes("line 11"), collapsed);
	}

	// A message sent before the child's stream is up waits and goes out as soon as it is.
	{
		process.env.FAKE_PI_SCENARIO = "slow";
		const { result } = run("subagent", { agent: "scout", task: "Early bird", wait: false });
		const earlyId = renderWidget().match(/● (scout-\d+)/)?.[1];
		const early = await run("subagent_send", { runIds: [earlyId], message: "Early steer", mode: "steer" }).result;
		await result;
		check("a message to a subagent that is still starting is queued", /queued \(the subagent has not started yet\)/.test(early.content[0].text), early.content[0].text);
		const earlyDone = await run("subagent_wait", { runIds: [earlyId] }).result;
		check("the queued message is sent once the stream is up and delivered", /completed in/.test(earlyDone.content[0].text) && log().includes('"message":"Early steer"') && log().includes('delivered steer "Early steer"'), earlyDone.content[0].text);
		await fireBefore(); // deliver it so later checks are not affected
	}

	console.log("\n-- send now (ctrl+shift+m) cuts a blocking wait short; a plain message waits its turn");
	process.env.FAKE_PI_SCENARIO = "slow";
	{
		const { result } = run("subagent", { agent: "scout", task: "Long one" });
		await waitFor(() => widget !== undefined && /read src\/a\.ts/.test(renderWidget()));
		check("the dock hints how to enter it and how to send now", /↓ agents · ctrl\+shift\+m send now/.test(renderWidget()), renderWidget());
		let settled = false;
		void result.then(() => (settled = true));
		// Enter: a steer queued behind the tool batch like any other; the wait goes on.
		pendingCount = 1;
		await fire("input", { text: "check X too", streamingBehavior: "steer", source: "interactive" });
		await sleep(300);
		check("a plain message is queued by default: the wait goes on", settled === false && widget !== undefined);
		// ctrl+shift+m with nothing typed: the queue goes out now.
		await shortcuts.get("ctrl+shift+m").handler(ctx);
		const res = await Promise.race([result, sleep(3000).then(() => undefined)]);
		pendingCount = 0;
		check("send now delivers the queue: the blocking wait returns at once", res !== undefined && /still running/.test(res.content[0].text) && /Interrupted: the user sent a message right away/.test(res.content[0].text) && res.details.runs[0].active === true, res?.content[0].text);
		check("the tool row shows the interruption", /Interrupted: the user sent a message right away/.test(renderTool("subagent", "result", {}, res)));
		const snapshot = res.details.runs[0];
		check("the run goes on in the background", new RegExp(`● ${snapshot.runId} `).test(renderWidget()) && snapshot.background === true && entries("subagents/run").every((e) => e.data.runId !== snapshot.runId));
		check("the partial usage so far is accounted once, through the tool", res.usage?.totalTokens === 120, res.usage);
		const id = snapshot.runId;
		// ctrl+shift+m with text typed: the text is sent and goes out now.
		const again = run("subagent_wait", { runIds: [id] });
		await waitFor(() => again.updates.length > 0);
		editorText = "are you there?";
		await shortcuts.get("ctrl+shift+m").handler(ctx);
		const second = await again.result;
		check("send now sends the typed text as a steer and cuts subagent_wait too", sentUserMessages.at(-1)?.content === "are you there?" && sentUserMessages.at(-1)?.options?.deliverAs === "steer" && editorText === "" && /Interrupted: the user sent a message right away/.test(second.content[0].text) && second.details.runs[0].active === true, { sent: sentUserMessages.at(-1), text: second.content[0].text });
		const final = await run("subagent_wait", { runIds: [id] }).result;
		check("the run finishes and its result is collected", /completed in/.test(final.content[0].text) && /Final answer: 42/.test(final.content[0].text), final.content[0].text);
		const recorded = usageRecords.filter((u) => u.note === id).reduce((sum, u) => sum + u.usage.totalTokens, 0);
		check("its usage is counted exactly once across the interruption and the finish", recorded + (second.usage?.totalTokens ?? 0) + (final.usage?.totalTokens ?? 0) + (res.usage?.totalTokens ?? 0) === 350, { recorded, again: second.usage, final: final.usage });
		check("a result collected by wait counts as delivered", entries("subagents/delivered").some((e) => e.data.runId === id) && (await fireBefore()).result === undefined);
		// Idle: the key just sends the text; with nothing to send it says so.
		editorText = "while idle";
		idle = true;
		await shortcuts.get("ctrl+shift+m").handler(ctx);
		check("send now while idle sends the typed text as a normal message", sentUserMessages.at(-1)?.content === "while idle" && sentUserMessages.at(-1)?.options === undefined && editorText === "", sentUserMessages.at(-1));
		idle = false;
		const noticesBefore = notices.length;
		const sentBefore = sentUserMessages.length;
		await shortcuts.get("ctrl+shift+m").handler(ctx);
		check("nothing typed and nothing queued: a hint, no message", sentUserMessages.length === sentBefore && notices.length === noticesBefore + 1 && /Nothing to send/.test(notices.at(-1).message), notices.at(-1));
	}

	console.log("\n-- stop");
	let helperId;
	process.env.FAKE_PI_SCENARIO = "slow";
	{
		const { result } = run("subagent", { agent: "helper", task: "Long job", wait: false });
		const launched = (await result).details.runs[0];
		helperId = launched.runId;
		await waitFor(() => /tool_execution_start/.test(log().slice(log().lastIndexOf("start "))));
		const stopped = await run("subagent_stop", { runIds: [launched.runId] }).result;
		check("stop aborts a running subagent", /stopped after/.test(stopped.content[0].text) && stopped.details.runs[0].status === "aborted", stopped.content[0].text);
		check("child received abort", /command \{"id":"r\d+","type":"abort"\}/.test(log()));
		check("usage of a background run is recorded", usageRecords.some((u) => u.note === launched.runId), usageRecords.map((u) => u.note));
	}

	console.log("\n-- resume a finished run");
	{
		const before = log().split("\n").filter((l) => l.startsWith("start ")).length;
		const resumed = await run("subagent_send", { runIds: ["scout-1"], message: "Now do it again, briefly", mode: "steer" }).result;
		check("send to a finished run resumes it", /scout-1: it had finished; resumed its session with your message\. Now: /.test(resumed.content[0].text), resumed.content[0].text);
		const final = await run("subagent_wait", { runIds: ["scout-1"] }).result;
		check("resumed run finishes again", /scout-1: completed in/.test(final.content[0].text) && /Final answer: 42/.test(final.content[0].text), final.content[0].text);
		check("a kept-alive child is continued with a prompt, without a restart", log().includes(`"type":"prompt","message":"Now do it again, briefly"`) && log().split("\n").filter((l) => l.startsWith("start ")).length === before);
		// A child that was stopped (closed) is respawned from its session file.
		const respawned = await run("subagent_send", { runIds: [helperId], message: "Try again" }).result;
		const again = await run("subagent_wait", { runIds: [helperId] }).result;
		const starts = log().split("\n").filter((l) => l.startsWith("start "));
		const respawnArgs = startArgs(starts.length - 1);
		check("a closed child is respawned with --session <file>", /resumed its session/.test(respawned.content[0].text) && /completed in/.test(again.content[0].text) && (respawnArgs[respawnArgs.indexOf("--session") + 1] ?? "").endsWith(`${helperId}.jsonl`), respawnArgs);
		const scoutEntries = entries("subagents/run").filter((e) => e.data.runId === "scout-1");
		check("entry per segment", scoutEntries.length === 2 && scoutEntries[1].data.segment === 2, scoutEntries.map((e) => e.data.segment));
	}

	console.log("\n-- failures");
	process.env.FAKE_PI_SCENARIO = "fail";
	{
		const res = await run("subagent", { agent: "reviewer", task: "Review" }).result;
		check("model error is reported as a failed run", res.isError === true && /failed after .+ — fake model error/.test(res.content[0].text), res.content[0].text);
		check("project agent overrides the builtin (system prompt comes from the project file)", /Project review prompt\./.test(log().split("\n").filter((l) => l.startsWith("start ")).at(-1)));
		const bad = await run("subagent", { agent: "nobody", task: "x" }).result;
		check("unknown agent lists the roster", bad.isError === true && /Unknown agent "nobody"/.test(bad.content[0].text) && /helper:/.test(bad.content[0].text), bad.content[0].text);
		process.env.FAKE_PI_SCENARIO = "text-only";
	}

	console.log("\n-- concurrency");
	let firstScoutId;
	{
		const startsBefore = log().split("\n").filter((l) => l.startsWith("start ")).length;
		const a = run("subagent", { agent: "scout", task: "A", wait: false }).result;
		const b = run("subagent", { agent: "scout", task: "B", wait: false }).result;
		const c = run("subagent", { agent: "scout", task: "C", wait: false }).result;
		const d = run("subagent", { agent: "scout", task: "D", wait: false }).result;
		const e = run("subagent", { agent: "scout", task: "E", wait: false }).result;
		const all = await Promise.all([a, b, c, d, e]);
		check("five launches, five children at once: no cap", all.every((r) => r.details.runs[0].active && r.details.runs[0].status !== "queued" && r.details.runs[0].activity !== "queued"), all.map((r) => `${r.details.runs[0].runId}:${r.details.runs[0].activity}`));
		check("five children were started", log().split("\n").filter((l) => l.startsWith("start ")).length === startsBefore + 5);
		check("the dock shows four rows at a time and counts the rest", (renderWidget().match(/● scout-\d/g) ?? []).length === VISIBLE_ROWS && /\d+ more ↓/.test(renderWidget()), renderWidget());
		await run("subagent_wait", { runIds: all.map((r) => r.details.runs[0].runId) }).result;
		check("all five finish", all.every((r) => entries("subagents/run").some((e) => e.data.runId === r.details.runs[0].runId && e.data.status === "done")));
		firstScoutId = all[0].details.runs[0].runId;
	}

	console.log("\n-- the dock under the prompt: ↓ enters it, enter opens the run, esc returns");
	process.env.FAKE_PI_SCENARIO = "slow";
	{
		const editor = editorFactory(fakeTui, theme, keybindings);
		const down = "\x1b[B";
		const up = "\x1b[A";
		const { details } = await run("subagent", { agent: "scout", task: "Dock A", wait: false }).result;
		const second = (await run("subagent", { agent: "general", task: "Dock B", wait: false }).result).details.runs[0];
		const first = details.runs[0];
		await waitFor(() => dockRowsFor().filter((r) => r.snapshot.active).length >= 2);
		const rows = dockRowsFor();
		check("active runs come first, in launch order; the finished follow, freshest first", rows[0].runId === first.runId && rows[1].runId === second.runId && rows.slice(2).every((r) => !r.snapshot.active) && rows.length >= 2, rows.map((r) => r.runId));
		check("finished runs leave the dock after ten minutes", dockRowsFor(Date.now() + FINISHED_VISIBLE_MS + 1000).every((r) => r.snapshot.active));
		editor.setText("draft");
		editor.handleInput(down);
		check("↓ from the prompt focuses the first run, the draft intact", /▸ ● scout-\d+ \d+s/.test(renderWidget()) && /↑↓ move · enter open · esc prompt/.test(renderWidget()) && editor.getText() === "draft", renderWidget());
		editor.handleInput(down);
		check("↓ moves down", /▸ ● general-\d+ \d+s/.test(renderWidget()), renderWidget());
		editor.handleInput(up);
		editor.handleInput(up);
		check("↑ past the top returns to the prompt", !/▸/.test(renderWidget()) && editor.getText() === "draft", renderWidget());
		editor.handleInput(down);
		editor.handleInput("a");
		check("typing while the dock has the focus returns to the prompt and types there", !/▸/.test(renderWidget()) && editor.getText() === "drafta", editor.getText());
		editor.setText("");
		editor.handleInput(down);
		editor.handleInput("\x1b");
		check("esc returns to the prompt without aborting anything", !/▸/.test(renderWidget()) && dockRowsFor().filter((r) => r.snapshot.active).length >= 2, renderWidget());
		editor.handleInput(down);
		editor.handleInput("\r");
		await waitFor(() => panel !== undefined);
		check("enter opens the panel on the focused run", new RegExp(`┏━ ${first.runId} `).test(renderPanel()) && /Task: Dock A/.test(renderPanel()), renderPanel());
		press("escape");
		press("escape");
		await sleep(20);
		check("closing the panel leaves the focus in the prompt", panel === undefined && !/▸/.test(renderWidget()));
		// A multi-line prompt keeps ↓ for its own lines.
		editor.setText("line one\nline two");
		editor.handleInput(down);
		check("↓ on the last line of a multi-line prompt still enters the dock", /▸/.test(renderWidget()));
		editor.handleInput("\x1b");
		editor.setText("line one\nline two");
		editor.handleInput(up); // to the first line
		editor.handleInput(down);
		check("↓ inside a multi-line prompt moves the cursor, not the focus", editor.getCursor().line === 1 && !/▸/.test(renderWidget()), `${editor.getCursor().line} ${renderWidget()}`);
		editor.setText("");
		// Scrolling: more rows than fit.
		const more = await Promise.all(["C", "D", "E", "F"].map((task) => run("subagent", { agent: "scout", task, wait: false }).result));
		await waitFor(() => dockRowsFor().filter((r) => r.snapshot.active).length >= 6);
		const all = dockRowsFor();
		check("four rows visible, the rest counted below", (renderWidget().match(/● /g) ?? []).length === VISIBLE_ROWS && new RegExp(`${all.length - VISIBLE_ROWS} more ↓`).test(renderWidget()), renderWidget());
		editor.handleInput(down);
		for (let i = 0; i < VISIBLE_ROWS; i++) editor.handleInput(down);
		check("moving past the fourth row scrolls the list, counting what is above", /↑ 1/.test(renderWidget()) && new RegExp(`▸ ● ${all[VISIBLE_ROWS].runId} `).test(renderWidget()), renderWidget());
		editor.handleInput("\x1b");
		check("leaving the dock scrolls back to the top", !/↑ \d/.test(renderWidget()) && new RegExp(`● ${all[0].runId} `).test(renderWidget()), renderWidget());
		// A click on a row opens it.
		const dockComponent = widget.factory(fakeTui, theme);
		press("escape");
		press("escape");
		dockComponent.handleMouse({ type: "click", button: "left", y: 1 });
		dockComponent.dispose();
		await waitFor(() => panel !== undefined);
		check("a click on a row opens that run", new RegExp(`┏━ ${all[1].runId} `).test(renderPanel()), renderPanel());
		press("escape");
		press("escape");
		await sleep(20);
		await run("subagent_wait", {}).result;
	}
	console.log("\n-- panel: list, manual launch, run view, steering by hand, send to agent");
	process.env.FAKE_PI_SCENARIO = "slow";
	{
		fakeTui.terminal.rows = 80; // many runs by now: give the list room to show all of them
		const opened = commands.get("agents").handler("", ctx);
		await waitFor(() => panel !== undefined);
		check("panel opens as a right-anchored overlay, 95% wide", customOptions?.overlay === true && customOptions.overlayOptions.anchor === "right-center" && customOptions.overlayOptions.width === "95%");
		const list = renderPanel();
		check("the panel fills the height in the list view", renderPanel().split("\n").length === fakeTui.terminal.rows - 2, renderPanel().split("\n").length);
		check("list shows running, finished and available", /Running/.test(list) && /Finished/.test(list) && /Available/.test(list) && /general · all tools/.test(list) && /reviewer · all tools · Project reviewer/.test(list) && /helper · read/.test(list), list);
		// Move to the "general" agent row and launch by hand.
		let guard = 0;
		while (!/▸ general /.test(renderPanel()) && guard++ < 40) press("down");
		check("↓ moves through running, finished and available rows", /▸ general/.test(renderPanel()), renderPanel());
		press("enter");
		check("enter on an agent opens the task input", /New run: general/.test(renderPanel()) && /enter launch in the background/.test(renderPanel()), renderPanel());
		check("the panel fills the height in the input view", renderPanel().split("\n").length === fakeTui.terminal.rows - 2, renderPanel().split("\n").length);
		type("Summarize the repo");
		check("typing shows in the input", /Summarize the repo/.test(renderPanel()), renderPanel());
		press("enter");
		await waitFor(() => /Task: Summarize the repo/.test(renderPanel()));
		check("launching by hand opens the run view", /Task: Summarize the repo/.test(renderPanel()) && /\(general\)/.test(renderPanel()), renderPanel());
		await waitFor(() => /tool_execution_start/.test(log().slice(log().lastIndexOf("start "))));
		const runId = renderPanel().match(/┏━ (general-\d+)/)?.[1];
		{
			const frame = renderPanel().split("\n");
			const width = frame[0].length;
			check("the panel frame is closed on both sides", /^┏.+┓$/.test(frame[0]) && /^┗━+┛$/.test(frame[frame.length - 1]) && frame.slice(1, -1).every((l) => /^┃.+┃$/.test(l) && l.length === width), frame);
		}
		check("run view shows the live transcript", /Thinking \d+s/.test(renderPanel()) && /○ read src\/a\.ts|● read src\/a\.ts|✓ read src\/a\.ts/.test(renderPanel()), renderPanel());
		press("ctrl+t");
		await waitFor(() => /Let me think/.test(renderPanel()), 5000);
		check("ctrl+t reveals the subagent's thinking", /Let me think/.test(renderPanel()), renderPanel());
		press("ctrl+o");
		check("ctrl+o expands the tool arguments", /args: \{"path":"src\/a\.ts"\}/.test(renderPanel()), renderPanel());
		press("i");
		type("Be brief");
		press("enter");
		await waitFor(() => /command .*"steer","message":"Be brief"/.test(log()));
		check("i sends a steer from the panel", /steer \("?"?Be brief/.test(log()) || /Be brief/.test(log()));
		await waitFor(() => entries("subagents/run").find((e) => e.data.runId === runId)?.data.status === "done", 15_000);
		check("run finished while watched, with tool results expanded", /Final answer: 42/.test(renderPanel()) && /export const a = 1/.test(renderPanel()), renderPanel());
		check("the steer from the panel is in the transcript", /\(you\): Be brief/.test(renderPanel()), renderPanel());
		press("m");
		check("m hands the result to the agent", sentMessages.length === 1 && sentMessages[0].message.customType === "subagents/result" && new RegExp(`Result of subagent ${runId}`).test(sentMessages[0].message.content) && sentMessages[0].options?.triggerTurn === true, sentMessages[0]);
		press("escape");
		check("esc returns to the list", /Available/.test(renderPanel()) && /esc close/.test(renderPanel()), renderPanel());
		press("escape");
		await opened;
		check("esc closes the panel", panel === undefined);
		fakeTui.terminal.rows = 30;
		process.env.FAKE_PI_SCENARIO = "text-only";
		const { result: pending } = run("subagent", { agent: "scout", task: "Uncollected", wait: false });
		const pendingId = (await pending).details.runs[0].runId;
		await waitFor(() => entries("subagents/run").some((e) => e.data.runId === pendingId));
		const deliveredNow = await fireBefore();
		const deliveredIds = [...(deliveredNow.result?.message?.content ?? "").matchAll(/### (\S+) /g)].map((m) => m[1]);
		check("only uncollected model-launched results are delivered: not the scouts wait already collected, nor the manual run", deliveredIds.length === 1 && deliveredIds[0] === pendingId && !deliveredIds.includes(firstScoutId) && !deliveredIds.includes(runId), deliveredIds);
	}

	console.log("\n-- abort of the parent while blocking");
	process.env.FAKE_PI_SCENARIO = "slow";
	{
		const { result, controller } = run("subagent", { agent: "scout", task: "Will be cancelled" });
		await waitFor(() => /tool_execution_start/.test(log()) || widget !== undefined);
		await sleep(700);
		controller.abort();
		const res = await result;
		check("escaping the parent stops its blocking child", /stopped after/.test(res.content[0].text) && /command \{"id":"r\d+","type":"abort"\}/.test(log().split("\n").slice(-8).join("\n")), res.content[0].text);
		check("the stopped run stays listed as stopped", /⚠ scout-\d+ stopped \d+s/.test(renderWidget()), renderWidget());
	}

	console.log("\n-- a background result wakes an idle agent");
	process.env.FAKE_PI_SCENARIO = "text-only";
	{
		const before = sentMessages.length;
		idle = true;
		const { result } = run("subagent", { agent: "helper", task: "Wake me up", wait: false });
		const id = (await result).details.runs[0].runId;
		await waitFor(() => entries("subagents/run").some((e) => e.data.runId === id));
		await waitFor(() => sentMessages.length > before, 6000);
		const wake = sentMessages[before];
		check("a background run finishing while the agent is idle starts a turn with its result", wake?.options?.triggerTurn === true && wake.message.customType === "subagents/results" && new RegExp(`### ${id} \\(helper\\) — completed`).test(wake.message.content), wake);
		check("the wake counts as a delivery", entries("subagents/delivered").some((e) => e.data.runId === id) && (await fireBefore()).result === undefined);
		idle = false;
		const busyBefore = sentMessages.length;
		const { result: busy } = run("subagent", { agent: "helper", task: "While you work", wait: false });
		const busyId = (await busy).details.runs[0].runId;
		await waitFor(() => entries("subagents/run").some((e) => e.data.runId === busyId));
		await sleep(2000);
		check("while the agent is busy nothing is pushed", sentMessages.length === busyBefore);
		const { result: later } = await fireBefore();
		check("the result waits for the next turn instead", new RegExp(`### ${busyId}`).test(later?.message?.content ?? ""), later?.message?.content);
	}

	console.log("\n-- restore after reload");
	const history = () => renderPanel().match(/\b[\w]+-\d+\b/g) ?? [];
	{
		branch = [...appended];
		await fire("session_shutdown");
		await fire("session_start");
		fakeTui.terminal.rows = 80;
		const opened = commands.get("agents").handler("", ctx);
		await waitFor(() => panel !== undefined);
		const ids = history();
		check("history is restored from the session", ids.includes("scout-1") && ids.includes("general-2"), `${ids}\n${renderPanel()}`);
		press("escape");
		await opened;
		fakeTui.terminal.rows = 30;
		check("nothing pending after reload (everything was delivered)", (await fireBefore()).result === undefined);
		const panelOpened = commands.get("agents").handler("scout-1", ctx);
		await waitFor(() => panel !== undefined);
		await waitFor(() => /Final answer: 42/.test(renderPanel()), 5000);
		check("a restored run shows its transcript from the session file", /Task: Find the auth code/.test(renderPanel()) && /✓ read src\/a\.ts/.test(renderPanel()), renderPanel());
		press("escape");
		press("escape");
		await panelOpened;
		const resumed = await run("subagent_send", { runIds: ["scout-1"], message: "Once more" }).result;
		const final = await run("subagent_wait", { runIds: ["scout-1"] }).result;
		check("a restored run can be resumed by id", /resumed its session/.test(resumed.content[0].text) && /scout-1: completed in/.test(final.content[0].text), resumed.content[0].text);
		// An undelivered background result (run entry without a later delivered entry) is delivered after reload.
		const delivered = appended.findIndex((e) => e.customType === "subagents/delivered" && e.data.runId === "general-2");
		branch = [...appended];
		branch.splice(delivered, 1);
		await fire("session_shutdown");
		await fire("session_start");
		const { result: pending } = await fireBefore();
		check("an undelivered background result survives a reload", /### general-2/.test(pending?.message?.content ?? ""), pending?.message?.content);
	}

	console.log("\n-- shutdown");
	{
		process.env.FAKE_PI_SCENARIO = "slow";
		const { result } = run("subagent", { agent: "scout", task: "Still running", wait: false });
		await result;
		await fire("session_shutdown");
		check("session shutdown clears the widget and closes children", widget === undefined);
	}

	console.log("\n-- a cap, when configured");
	{
		process.env.PI_SUBAGENTS_MAX_CONCURRENT = "2";
		process.env.FAKE_PI_SCENARIO = "slow";
		extension(pi); // registered again: the fresh registry reads the cap
		await fire("session_start");
		const startsBefore = log().split("\n").filter((l) => l.startsWith("start ")).length;
		const a = run("subagent", { agent: "scout", task: "A", wait: false }).result;
		const b = run("subagent", { agent: "scout", task: "B", wait: false }).result;
		const c = run("subagent", { agent: "scout", task: "C", wait: false }).result;
		const all = await Promise.all([a, b, c]);
		check("PI_SUBAGENTS_MAX_CONCURRENT queues the rest", all[2].details.runs[0].status === "queued" && all[2].details.runs[0].activity === "queued" && log().split("\n").filter((l) => l.startsWith("start ")).length === startsBefore + 2, all.map((r) => r.details.runs[0].activity));
		await run("subagent_wait", { runIds: all.map((r) => r.details.runs[0].runId) }).result;
		check("the queued run starts once a slot frees, and all finish", all.every((r) => entries("subagents/run").some((e) => e.data.runId === r.details.runs[0].runId && e.data.status === "done")));
		delete process.env.PI_SUBAGENTS_MAX_CONCURRENT;
		await fire("session_shutdown");
	}
} finally {
	rmSync(sandbox, { recursive: true, force: true });
}

console.log(failed === 0 ? "\nAll checks passed." : `\n${failed} check(s) failed.`);
process.exit(failed === 0 ? 0 : 1);
