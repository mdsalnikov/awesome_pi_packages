/**
 * A child `pi` process in RPC mode: JSONL commands on stdin, responses and session events on stdout.
 *
 * The process is only the transport. What the events mean for a run is decided in runs.ts.
 */
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { appendFileSync, existsSync } from "node:fs";
import { basename } from "node:path";

/** Any stdout record: a session event, or a `response` to a command. */
export interface RpcRecord {
	type: string;
	[key: string]: unknown;
}

export interface RunnerExit {
	code: number | null;
	signal: string | null;
	stderr: string;
}

export interface RunnerOptions {
	command: string;
	args: string[];
	cwd: string;
	env: Record<string, string>;
	/** Every non-response record from stdout, in arrival order. */
	onEvent: (event: RpcRecord) => void;
	onExit: (info: RunnerExit) => void;
}

interface Pending {
	resolve: (value: unknown) => void;
	reject: (error: Error) => void;
	timer?: ReturnType<typeof setTimeout>;
}

/** How long a child may take to answer its first command (extensions and MCP servers start first). */
const READY_TIMEOUT_MS = 60_000;
const STDERR_CAP = 64 * 1024;

export class ChildRunner {
	readonly proc: ChildProcess;
	private readonly options: RunnerOptions;
	private pending = new Map<string, Pending>();
	private requestId = 0;
	private stderrText = "";
	private buffer = "";
	private exited = false;
	private exitInfo: RunnerExit | undefined;
	private exitListeners: Array<(info: RunnerExit) => void> = [];

	private constructor(proc: ChildProcess, options: RunnerOptions) {
		this.proc = proc;
		this.options = options;
		proc.stdout?.on("data", (data: Buffer | string) => this.onStdout(typeof data === "string" ? data : data.toString("utf8")));
		proc.stderr?.on("data", (data: Buffer | string) => {
			const text = typeof data === "string" ? data : data.toString("utf8");
			if (this.stderrText.length < STDERR_CAP) this.stderrText += text;
		});
		proc.on("error", (error) => {
			this.settleExit({ code: null, signal: null, stderr: `${this.stderrText}\n${error.message}` });
		});
		proc.on("close", (code, signal) => {
			this.flushStdout();
			this.settleExit({ code, signal, stderr: this.stderrText });
		});
	}

	/** Spawns the process and waits until it answers `get_state`, so commands can be sent right away. */
	static async start(options: RunnerOptions): Promise<ChildRunner> {
		const proc = spawn(options.command, options.args, {
			cwd: options.cwd,
			env: { ...process.env, ...options.env },
			stdio: ["pipe", "pipe", "pipe"],
			shell: false,
		});
		const runner = new ChildRunner(proc, options);
		try {
			await runner.request("get_state", {}, READY_TIMEOUT_MS);
		} catch (error) {
			const info = runner.exitInfo;
			await runner.close().catch(() => undefined);
			if (info) throw new Error(startFailure(options, info));
			throw error;
		}
		return runner;
	}

	get isExited(): boolean {
		return this.exited;
	}

	get stderr(): string {
		return this.stderrText;
	}

	/** Calls `listener` once the process has exited (immediately when it already has). Returns an unsubscribe. */
	onExit(listener: (info: RunnerExit) => void): () => void {
		if (this.exitInfo) {
			listener(this.exitInfo);
			return () => undefined;
		}
		this.exitListeners.push(listener);
		return () => {
			this.exitListeners = this.exitListeners.filter((l) => l !== listener);
		};
	}

	/** Sends a command and waits for its response; rejects on `success: false`, exit or timeout. */
	request<T = unknown>(type: string, payload: Record<string, unknown> = {}, timeoutMs?: number): Promise<T> {
		if (this.exited || !this.proc.stdin?.writable) {
			return Promise.reject(new Error(childExited(this.exitInfo)));
		}
		const id = `r${++this.requestId}`;
		return new Promise<T>((resolve, reject) => {
			const entry: Pending = { resolve: (value) => resolve(value as T), reject };
			if (timeoutMs) {
				entry.timer = setTimeout(() => {
					this.pending.delete(id);
					reject(new Error(`Child pi did not answer ${type} within ${timeoutMs}ms`));
				}, timeoutMs);
			}
			this.pending.set(id, entry);
			const text = `${JSON.stringify({ id, type, ...payload })}\n`;
			debug(`${this.options.args[this.options.args.indexOf("-n") + 1] ?? "child"} → ${text.slice(0, 300)}`);
			this.proc.stdin!.write(text);
		});
	}

	prompt(message: string, streamingBehavior?: "steer" | "followUp"): Promise<{ disposition: string }> {
		return this.request("prompt", { message, streamingBehavior }, 30_000);
	}

	steer(message: string): Promise<{ disposition: string }> {
		return this.request("steer", { message }, 30_000);
	}

	followUp(message: string): Promise<{ disposition: string }> {
		return this.request("follow_up", { message }, 30_000);
	}

	/** Aborts the current run and resolves once the child is idle. */
	async abort(): Promise<void> {
		await this.request("abort", {}, 30_000);
	}

	getState<T>(): Promise<T> {
		return this.request<T>("get_state", {}, 30_000);
	}

	/** Orderly shutdown: end stdin, then SIGTERM, then SIGKILL. Safe to call more than once. */
	async close(): Promise<void> {
		if (this.exited) return;
		const proc = this.proc;
		try {
			proc.stdin?.end();
		} catch {
			/* already closed */
		}
		await Promise.race([this.exitedAsync(), delay(3000)]);
		if (!this.exited) proc.kill("SIGTERM");
		await Promise.race([this.exitedAsync(), delay(2000)]);
		if (!this.exited) proc.kill("SIGKILL");
		await Promise.race([this.exitedAsync(), delay(2000)]);
	}

	private exitedAsync(): Promise<void> {
		return new Promise((resolve) => this.onExit(() => resolve()));
	}

	private onStdout(chunk: string): void {
		this.buffer += chunk;
		let newline = this.buffer.indexOf("\n");
		while (newline !== -1) {
			const line = this.buffer.slice(0, newline).replace(/\r$/, "");
			this.buffer = this.buffer.slice(newline + 1);
			if (line.trim()) this.handleLine(line);
			newline = this.buffer.indexOf("\n");
		}
	}

	private flushStdout(): void {
		if (this.buffer.trim()) this.handleLine(this.buffer.replace(/\r$/, ""));
		this.buffer = "";
	}

	private handleLine(line: string): void {
		let record: RpcRecord;
		try {
			record = JSON.parse(line) as RpcRecord;
		} catch {
			return; // stdout carries protocol records only; anything else is ignored
		}
		debug(`${this.options.args[this.options.args.indexOf("-n") + 1] ?? "child"} ← ${line.slice(0, 300)}`);
		if (record.type === "response") {
			const id = String(record.id ?? "");
			const pending = this.pending.get(id);
			if (!pending) return;
			this.pending.delete(id);
			if (pending.timer) clearTimeout(pending.timer);
			if (record.success === false) pending.reject(new Error(String(record.error ?? "command failed")));
			else pending.resolve(record.data);
			return;
		}
		this.options.onEvent(record);
	}

	private settleExit(info: RunnerExit): void {
		if (this.exited) return;
		this.exited = true;
		this.exitInfo = info;
		for (const pending of this.pending.values()) {
			if (pending.timer) clearTimeout(pending.timer);
			pending.reject(new Error(childExited(info)));
		}
		this.pending.clear();
		const listeners = this.exitListeners;
		this.exitListeners = [];
		for (const listener of listeners) listener(info);
		this.options.onExit(info);
	}
}

/** `PI_SUBAGENTS_DEBUG=<file>` records every record to and from the children. */
export function debug(line: string): void {
	const file = process.env.PI_SUBAGENTS_DEBUG;
	if (!file) return;
	try {
		appendFileSync(file, `${new Date().toISOString()} ${line}\n`);
	} catch {
		/* diagnostics only */
	}
}

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

export function childExited(info: RunnerExit | undefined): string {
	if (!info) return "Child pi is not running";
	return `Child pi exited (${info.signal ? `signal ${info.signal}` : `code ${info.code}`})${
		info.stderr.trim() ? `: ${info.stderr.trim().split("\n").slice(-3).join(" | ")}` : ""
	}`;
}

function startFailure(options: RunnerOptions, info: RunnerExit): string {
	const tail = info.stderr.trim().split("\n").slice(-4).join("\n");
	return `Failed to start child pi (${basename(options.command)}): exited ${
		info.signal ? `with signal ${info.signal}` : `with code ${info.code}`
	}${tail ? `\n${tail}` : ""}${existsSync(options.cwd) ? "" : `\nWorking directory does not exist: ${options.cwd}`}`;
}

/**
 * How to start `pi` for a child: the CLI this process was started from, else `pi` on PATH.
 * `PI_SUBAGENTS_PI` overrides both with a path to an executable.
 */
export function getPiInvocation(): { command: string; args: string[] } {
	const override = process.env.PI_SUBAGENTS_PI;
	if (override) return { command: override, args: [] };

	const currentScript = process.argv[1];
	// Bun-compiled binaries report an embedded entry as argv[1], which does not exist on disk.
	const isBunVirtualScript =
		currentScript !== undefined &&
		(currentScript.startsWith("/$bunfs/root/") || /^[A-Za-z]:[\\/]~BUN[\\/]root[\\/]/.test(currentScript));
	if (currentScript && !isBunVirtualScript && existsSync(currentScript)) {
		return { command: process.execPath, args: [currentScript] };
	}
	const execName = basename(process.execPath).toLowerCase();
	if (!/^(node|bun)(\.exe)?$/.test(execName)) return { command: process.execPath, args: [] };
	return { command: "pi", args: [] };
}
