/**
 * Wraps the renderers of every tool (built-in, extension, MCP).
 *
 * Collapsed (ctrl+o off): the row renders nothing, so the run summary line is the only trace of
 * the step. Failed tools stay visible. Expanded (ctrl+o on): the tool's own renderers, framed
 * like pi's default shell.
 */
import type { Theme, ToolRenderers } from "@earendil-works/pi-coding-agent";
import { Box, Container, MouseRegion, Text, type Component } from "@earendil-works/pi-tui";

/** What pi passes to every `renderCall` / `renderResult`. */
type ToolRenderContext = Parameters<NonNullable<ToolRenderers["renderCall"]>>[2];

/** Per-row state, shared by `renderCall` and `renderResult`. */
interface RowState {
	box?: Box;
	wrap?: MouseRegion;
}

const FALLBACK_PREVIEW_LINES = 10;
const COLLAPSED_ARGS_CHARS = 100;

/** Pending, failed and finished rows use pi's tool background colors. */
function background(theme: Theme, context: ToolRenderContext): (text: string) => string {
	const token = context.isPartial ? "toolPendingBg" : context.isError ? "toolErrorBg" : "toolSuccessBg";
	return (text) => theme.bg(token, text);
}

/** pi's generic tool header: the name, then the arguments. */
function fallbackCall(toolName: string, args: unknown, theme: Theme, expanded: boolean): Text {
	const header = theme.fg("toolTitle", theme.bold(toolName));
	if (args == null) return new Text(header, 0, 0);
	const entries =
		typeof args === "object" && !Array.isArray(args)
			? Object.entries(args as Record<string, unknown>)
			: [["args", args] as [string, unknown]];
	if (entries.length === 0) return new Text(header, 0, 0);
	if (expanded) {
		const lines = entries.map(([key, value]) => {
			const text = typeof value === "string" ? value : (JSON.stringify(value, null, 2) ?? String(value));
			return `  ${key}: ${text.replace(/\t/g, "   ").replace(/\r/g, "").split("\n").join("\n    ")}`;
		});
		return new Text(`${header}\n${theme.fg("muted", lines.join("\n"))}`, 0, 0);
	}
	const pairs = entries.map(([key, value]) => `${key}=${JSON.stringify(value) ?? String(value)}`).join(" ");
	const preview = pairs.length > COLLAPSED_ARGS_CHARS ? `${pairs.slice(0, COLLAPSED_ARGS_CHARS - 3)}...` : pairs;
	return new Text(`${header} ${theme.fg("muted", preview)}`, 0, 0);
}

/** pi's generic result body: the text output, with a preview of ten lines when collapsed. */
function fallbackResult(
	result: { content: Array<{ type: string; text?: string }> },
	options: { expanded: boolean },
	theme: Theme,
	context: ToolRenderContext,
): Text | undefined {
	const output = result.content
		.filter((item) => item.type === "text")
		.map((item) => item.text ?? "")
		.join("\n");
	if (!output) return undefined;
	const lines = output.split("\n");
	const shown = options.expanded ? lines : lines.slice(0, FALLBACK_PREVIEW_LINES);
	let text = shown.map((line) => theme.fg("toolOutput", line)).join("\n");
	const remaining = lines.length - shown.length;
	if (remaining > 0) {
		text += `${theme.fg("muted", `\n... (${remaining} more lines,`)} ${context.keyHint("app.tools.expand", "to expand")}${theme.fg("muted", ")")}`;
	}
	return new Text(text, 0, 0);
}

/**
 * `toggleExpanded` flips the tool view, as ctrl+o does. Clicking a row calls it.
 */
export function createCollapseToolRenderer(
	toggleExpanded: () => void,
): (toolName: string, next: () => ToolRenderers | undefined) => ToolRenderers {
	return (toolName, next) => {
		const base = next();
		// A tool that frames itself keeps its framing when expanded; only the default shell is rebuilt here.
		const selfShell = base?.renderShell === "self";

		const click = (child: Component) =>
			new MouseRegion(child, (event) => {
				if (event.type !== "click" || event.button !== "left") return undefined;
				toggleExpanded();
				return { handled: true };
			});

		return {
			renderShell: "self",
			renderCall(args, theme, context) {
				const state = context.state as RowState;
				if (!context.expanded && !context.isError) return new Container();

				const call = base?.renderCall
					? base.renderCall(args, theme, context)
					: fallbackCall(toolName, args, theme, context.expanded);
				if (selfShell) return call;

				state.box ??= new Box(context.outputPad, 1);
				state.box.setPaddingX(context.outputPad);
				state.box.setBgFn(background(theme, context));
				state.box.clear();
				state.box.addChild(call);
				state.wrap ??= click(state.box);
				return state.wrap;
			},
			renderResult(result, options, theme, context) {
				const state = context.state as RowState;
				if (!context.expanded && !context.isError) return new Container();

				const component = base?.renderResult
					? base.renderResult(result, options, theme, context)
					: fallbackResult(result, options, theme, context);
				if (selfShell || !state.box || !state.wrap) return component ?? new Container();

				state.box.setBgFn(background(theme, context));
				if (component) state.box.addChild(component);
				return new Container();
			},
		};
	};
}
