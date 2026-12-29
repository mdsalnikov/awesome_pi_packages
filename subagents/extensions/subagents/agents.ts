/**
 * Agent definitions: markdown files with YAML frontmatter (`name`, `description`, optional `tools`, `model`)
 * and the system prompt as the body.
 *
 * Sources, in order of precedence: project `.pi/agents` (only when the project is trusted), user
 * `<agent-dir>/agents`, and the agents shipped with this package.
 */
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CONFIG_DIR_NAME, getAgentDir, parseFrontmatter } from "@earendil-works/pi-coding-agent";

export type AgentSource = "builtin" | "user" | "project";

export interface AgentDef {
	name: string;
	description: string;
	/** Tool allowlist; undefined inherits the parent's tools. */
	tools?: string[];
	/** `provider/id`; undefined inherits the parent's model. */
	model?: string;
	systemPrompt: string;
	source: AgentSource;
	filePath: string;
}

type AgentFrontmatter = {
	name?: unknown;
	description?: unknown;
	tools?: unknown;
	model?: unknown;
};

const BUILTIN_DIR = fileURLToPath(new URL("../../agents/", import.meta.url));

/** `tools: read, bash` and `tools: [read, bash]` are both valid YAML. */
function parseToolList(value: unknown): string[] | undefined {
	const raw = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [];
	const tools = raw
		.filter((t): t is string => typeof t === "string")
		.map((t) => t.trim())
		.filter(Boolean);
	return tools.length > 0 ? tools : undefined;
}

function loadAgentsFromDir(dir: string, source: AgentSource): AgentDef[] {
	const agents: AgentDef[] = [];
	if (!existsSync(dir)) return agents;
	let entries;
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch {
		return agents;
	}
	for (const entry of entries) {
		if (!entry.name.endsWith(".md")) continue;
		if (!entry.isFile() && !entry.isSymbolicLink()) continue;
		const filePath = join(dir, entry.name);
		let content: string;
		try {
			content = readFileSync(filePath, "utf-8");
		} catch {
			continue;
		}
		let frontmatter: Record<string, unknown>;
		let body: string;
		try {
			({ frontmatter, body } = parseFrontmatter<AgentFrontmatter>(content));
		} catch {
			continue;
		}
		const meta = frontmatter as AgentFrontmatter;
		if (typeof meta.name !== "string" || typeof meta.description !== "string") continue;
		agents.push({
			name: meta.name,
			description: meta.description,
			tools: parseToolList(meta.tools),
			model: typeof meta.model === "string" ? meta.model : undefined,
			systemPrompt: body.trim(),
			source,
			filePath,
		});
	}
	return agents.sort((a, b) => a.name.localeCompare(b.name));
}

function isDirectory(p: string): boolean {
	try {
		return statSync(p).isDirectory();
	} catch {
		return false;
	}
}

/** Nearest `.pi/agents` directory at or above `cwd`. */
export function findProjectAgentsDir(cwd: string): string | undefined {
	let current = resolve(cwd);
	for (;;) {
		const candidate = join(current, CONFIG_DIR_NAME, "agents");
		if (isDirectory(candidate)) return candidate;
		const parent = dirname(current);
		if (parent === current) return undefined;
		current = parent;
	}
}

/**
 * All agents visible from `cwd`. A name defined closer to the project wins over one further away:
 * project over user, user over builtin.
 */
export function discoverAgents(cwd: string, options: { project: boolean }): AgentDef[] {
	const byName = new Map<string, AgentDef>();
	for (const agent of loadAgentsFromDir(BUILTIN_DIR, "builtin")) byName.set(agent.name, agent);
	for (const agent of loadAgentsFromDir(join(getAgentDir(), "agents"), "user")) byName.set(agent.name, agent);
	if (options.project) {
		const dir = findProjectAgentsDir(cwd);
		if (dir) for (const agent of loadAgentsFromDir(dir, "project")) byName.set(agent.name, agent);
	}
	return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function findAgent(agents: AgentDef[], name: string): AgentDef | undefined {
	return agents.find((agent) => agent.name === name);
}

/** One line per agent for the system prompt and tool descriptions. */
export function formatRoster(agents: AgentDef[], max = 12): string {
	return agents
		.slice(0, max)
		.map((a) => `- ${a.name}: ${a.description}${a.tools ? ` (tools: ${a.tools.join(", ")})` : ""}`)
		.join("\n");
}

/** Real path of the project agents directory, when it is the one trusted for this cwd. */
export function trustedProjectAgentsDir(cwd: string): string | undefined {
	const dir = findProjectAgentsDir(cwd);
	if (!dir) return undefined;
	try {
		return realpathSync(dir);
	} catch {
		return undefined;
	}
}
