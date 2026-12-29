#!/usr/bin/env node
/**
 * A fake `pi --mode rpc` for scripts/smoke.mjs: just enough of the protocol to drive the extension.
 *
 *   FAKE_PI_SCENARIO=default    one tool call, then a final answer
 *   FAKE_PI_SCENARIO=text-only  no tool call, just a final answer
 *   FAKE_PI_SCENARIO=slow       like default, with a 4 s tool call
 *   FAKE_PI_SCENARIO=fail       the model reports an error
 *   FAKE_PI_LOG=<file>          records the argv it was started with and every command it receives
 *
 * It also writes a session file in pi's format, so the transcript of a finished run can be read back.
 */
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
const arg = (name) => {
	const index = args.indexOf(name);
	return index === -1 ? undefined : args[index + 1];
};
const scenario = process.env.FAKE_PI_SCENARIO ?? "default";
const log = process.env.FAKE_PI_LOG;
const logLine = (line) => {
	if (log) appendFileSync(log, `${line}\n`);
};
const sessionDir = arg("--session-dir");
const name = arg("-n") ?? "fake";
const model = arg("--model");
let sessionFile = arg("--session");
if (!sessionFile && sessionDir) {
	mkdirSync(sessionDir, { recursive: true });
	sessionFile = join(sessionDir, `${name}.jsonl`);
	writeFileSync(
		sessionFile,
		`${JSON.stringify({ type: "session", version: 3, id: name, timestamp: new Date().toISOString(), cwd: process.cwd() })}\n`,
	);
}
logLine(`start ${JSON.stringify(args)} depth=${process.env.PI_SUBAGENTS_DEPTH}`);

let entryId = 0;
const appendSession = (entry) => {
	if (sessionFile) appendFileSync(sessionFile, `${JSON.stringify({ id: `e${++entryId}`, parentId: null, timestamp: new Date().toISOString(), ...entry })}\n`);
};

const out = (record) => process.stdout.write(`${JSON.stringify(record)}\n`);
const emit = (event) => {
	out(event);
	if (event.type === "message_end") appendSession({ type: "message", message: event.message });
	if (/^(tool_execution_start|tool_execution_end|agent_start|agent_settled|message_end:user)/.test(event.type) || (event.type === "message_end" && event.message.role === "user")) {
		logLine(`event ${event.type}${event.message?.role ? `:${event.message.role}` : ""}`);
	}
};
const respond = (id, command, data) => out({ type: "response", id, command, success: true, data });
const usage = (input, output) => ({
	input,
	output,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: input + output,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.001 },
});
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let streaming = false;
let turn = 0;
let aborted = false;
let generation = 0;
const steerQueue = [];
const followUpQueue = [];
const timers = new Set();
const later = (ms, fn) => {
	const timer = setTimeout(() => {
		timers.delete(timer);
		fn();
	}, ms);
	timers.add(timer);
};

const userMessage = (text) => ({ role: "user", content: text, timestamp: Date.now() });

async function runTurn(text) {
	emit({ type: "message_start", message: userMessage(text) });
	emit({ type: "message_end", message: userMessage(text) });
	emit({ type: "agent_start" });
	const current = generation;
	for (;;) {
		if (current !== generation) return;
		turn++;
		emit({ type: "turn_start" });
		emit({ type: "message_start", message: { role: "assistant", content: [], stopReason: "pending" } });
		emit({ type: "message_update", usage: usage(0, 0), assistantMessageEvent: { type: "thinking_start", contentIndex: 0 } });
		later(100, () => emit({ type: "message_update", usage: usage(0, 0), assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: `Let me think about turn ${turn}... ` } }));
		await sleep(250);
		if (current !== generation) return;
		const thinking = `Let me think about turn ${turn}... `;
		emit({ type: "message_update", usage: usage(0, 0), assistantMessageEvent: { type: "thinking_end", contentIndex: 0, content: thinking } });

		if (scenario === "fail") {
			const message = { role: "assistant", content: [{ type: "thinking", thinking }], model: model ?? "fake-1", stopReason: "error", errorMessage: "fake model error", usage: usage(10, 1), timestamp: Date.now() };
			emit({ type: "message_end", message });
			emit({ type: "turn_end", message, toolResults: [] });
			break;
		}

		if (turn === 1 && scenario !== "text-only") {
			emit({ type: "message_update", usage: usage(0, 0), assistantMessageEvent: { type: "text_start", contentIndex: 1 } });
			emit({ type: "message_update", usage: usage(0, 0), assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "Working on it. " } });
			emit({ type: "message_update", usage: usage(0, 0), assistantMessageEvent: { type: "text_end", contentIndex: 1, content: "Working on it. " } });
			emit({ type: "message_update", usage: usage(0, 0), assistantMessageEvent: { type: "toolcall_start", contentIndex: 2, id: "call_1", toolName: "read" } });
			emit({ type: "message_update", usage: usage(10, 2), assistantMessageEvent: { type: "toolcall_end", contentIndex: 2, toolCall: { id: "call_1", name: "read", arguments: { path: "src/a.ts" } } } });
			const message = {
				role: "assistant",
				content: [
					{ type: "thinking", thinking },
					{ type: "text", text: "Working on it. " },
					{ type: "toolCall", id: "call_1", name: "read", arguments: { path: "src/a.ts" } },
				],
				model: model ?? "fake-1",
				stopReason: "toolUse",
				usage: usage(100, 20),
				timestamp: Date.now(),
			};
			emit({ type: "message_end", message });
			emit({ type: "tool_execution_start", toolCallId: "call_1", toolName: "read", args: { path: "src/a.ts" } });
			await sleep(scenario === "slow" ? 4000 : 300);
			if (current !== generation) return;
			emit({
				type: "tool_execution_end",
				toolCallId: "call_1",
				toolName: "read",
				result: { content: [{ type: "text", text: "export const a = 1;\nexport const b = 2;" }], details: {} },
				isError: false,
				durationMs: 300,
			});
			emit({ type: "message_end", message: { role: "toolResult", toolCallId: "call_1", toolName: "read", content: [{ type: "text", text: "export const a = 1;\nexport const b = 2;" }], isError: false, durationMs: 300, timestamp: Date.now() } });
			emit({ type: "turn_end", message, toolResults: [] });
			if (steerQueue.length > 0) {
				const steer = steerQueue.shift();
				logLine(`delivered steer ${JSON.stringify(steer)}`);
				emit({ type: "message_start", message: userMessage(steer) });
				emit({ type: "message_end", message: userMessage(steer) });
			}
			continue;
		}

		emit({ type: "message_update", usage: usage(0, 0), assistantMessageEvent: { type: "text_start", contentIndex: 1 } });
		later(50, () => emit({ type: "message_update", usage: usage(0, 0), assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "Final answer: 42" } }));
		await sleep(100);
		if (current !== generation) return;
		const message = {
			role: "assistant",
			content: [{ type: "thinking", thinking }, { type: "text", text: "Final answer: 42" }],
			model: model ?? "fake-1",
			stopReason: "stop",
			usage: usage(200, 30),
			timestamp: Date.now(),
		};
		emit({ type: "message_update", usage: usage(200, 30), assistantMessageEvent: { type: "text_end", contentIndex: 1, content: "Final answer: 42" } });
		emit({ type: "message_end", message });
		emit({ type: "turn_end", message, toolResults: [] });
		break;
	}
	if (current !== generation) return;
	emit({ type: "agent_end", messages: [], willRetry: false });
	streaming = false;
	emit({ type: "agent_settled", aborted });
	if (followUpQueue.length > 0 && !aborted) {
		const next = followUpQueue.shift();
		logLine(`delivered follow-up ${JSON.stringify(next)}`);
		await start(next);
	}
}

async function start(text) {
	if (current) return;
	current = runTurn(text).finally(() => {
		current = undefined;
	});
}

let current = undefined;

async function prompt(text) {
	if (streaming) return { disposition: "queued" };
	streaming = true;
	aborted = false;
	turn = 0;
	await start(text);
	return { disposition: "started" };
}

const commands = {
	get_state: () => ({
		model: { provider: "fake", id: model ?? "fake-1", contextWindow: 1000, reasoning: true },
		thinkingLevel: "medium",
		isStreaming: streaming,
		isCompacting: false,
		steeringMode: "all",
		followUpMode: "one-at-a-time",
		sessionFile,
		sessionId: name,
		messageCount: 0,
		pendingMessageCount: 0,
	}),
	prompt: async ({ message }) => prompt(message),
	steer: async ({ message }) => {
		steerQueue.push(message);
		return { disposition: "queued" };
	},
	follow_up: async ({ message }) => {
		followUpQueue.push(message);
		return { disposition: "queued" };
	},
	abort: async () => {
		aborted = true;
		generation++;
		for (const timer of timers) clearTimeout(timer);
		timers.clear();
		emit({ type: "agent_end", messages: [], willRetry: false });
		streaming = false;
		emit({ type: "agent_settled", aborted: true });
		return {};
	},
};

const lines = createInterface({ input: process.stdin, terminal: false });
lines.on("line", (line) => {
	if (!line.trim()) return;
	let command;
	try {
		command = JSON.parse(line);
	} catch {
		return out({ type: "response", command: "parse", success: false, error: "bad json" });
	}
	logLine(`command ${JSON.stringify(command)}`);
	const handler = commands[command.type];
	if (!handler) return out({ type: "response", id: command.id, command: command.type, success: false, error: `unknown command ${command.type}` });
	Promise.resolve(handler(command))
		.then((data) => respond(command.id, command.type, data ?? {}))
		.catch((error) => out({ type: "response", id: command.id, command: command.type, success: false, error: String(error?.message ?? error) }));
});
lines.on("close", () => process.exit(0));
