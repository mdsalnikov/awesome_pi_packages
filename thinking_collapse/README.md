# thinking-collapse

An extension for [pi](https://pi.dev) that collapses the agent's thinking and tool steps into a one-line summary above the answer — the way Antigravity and Claude Code do it. The answer stays, the intermediate steps are tucked away, and you can review them at any time.

```
> add validation to the form

✻ Worked for 1m 20s · thought 42s · 7 tools (read ×3, edit ×2, bash ×2)   ctrl+t thinking · ctrl+o steps

Added validation to src/form.ts: …
```

While the agent is working, the line is live and shows what is happening right now:

```
● Thinking 12s                                                     ctrl+t thinking · ctrl+o steps
● read src/form.ts · 17s · 2 tools (read, bash)                     ctrl+t thinking · ctrl+o steps
```

## Controls

These are pi's own keys; the extension does not intercept them:

| Key | Action |
|---|---|
| `ctrl+t` | Show / hide thinking blocks |
| `ctrl+o` | Expand / collapse tool rows (collapsed rows are not drawn; failed tools stay visible) |
| Click on a tool row | Same as `ctrl+o` |
| `/collapse` | Key hints |
| `/collapse keys` | For 15 seconds, writes raw key sequences to `$TMPDIR/thinking-collapse-keys.log` — use it if a key still doesn't work on some layout |

The hints in the summary line follow the keybindings in `keybindings.json`.

## Non-English keyboard layouts

`ctrl+t`, `ctrl+o` and the other Ctrl / Alt combinations work on the same physical keys on a Russian keyboard layout. Why they don't work without the extension: until the terminal confirms the Kitty keyboard protocol, pi enables xterm `modifyOtherKeys`, and the terminal reports Ctrl+T as `CSI 27;5;<key>~`, where `<key>` is the character of the current layout. On a Russian layout that's `CSI 27;5;1077~` (е), and pi matches against Latin codes and drops the keypress. The same happens to `ctrl+c` and the rest.

The extension listens to input before the editor does and replaces the layout character with the Latin letter of the same physical key (ЙЦУКЕН ↔ QWERTY), after which pi's own bindings fire. Only sequences where a Cyrillic letter comes with a modifier are rewritten; normal typing never produces them. Can be turned off with the `FIX_NON_LATIN_LAYOUT` constant.

## Install

```bash
pi install npm:thinking-collapse       # writes to ~/.pi/agent/settings.json
pi install /path/to/thinking_collapse  # from a local clone
pi -e /path/to/thinking_collapse       # try once, without saving to settings
```

No dependencies: pi supplies everything, and TypeScript is loaded through jiti without a build step.

To have thinking hidden right away rather than after the first `ctrl+t`, press `ctrl+t` once (pi remembers this as `hideThinkingBlock: true` in its settings) or put that value into `settings.json` yourself.

## How it works

- **Tool rows.** `pi.registerToolRenderer` wraps the renderers of all tools (built-in, extension, MCP). Collapsed: the row is not drawn at all. Expanded: the native renderers in the same frame pi uses; `edit` passes through with its own frame.
- **Summary line.** On `agent_start`, a `thinking-collapse/run` entry is added to the session; it is rendered above the agent's first message and recomputed on every frame. On `agent_settled`, a `thinking-collapse/summary` entry with the statistics is added; it is not displayed and exists so that the summary survives `/reload` and `pi -c`. Neither entry goes into the model's context.
- **Measurements.** Thinking time is the sum of the segments between `thinking_start` / `thinking_delta` and the end of the thought stream; working time is from `agent_start` to `agent_settled`; tools are counted on `tool_execution_start`.
- **Restore.** A run without a summary entry (interrupted by a reload) is reconstructed from tool results; its thinking time is unknown and not shown.

### What counts as a run

From the first `agent_start` to `agent_settled`. Follow-up requests (retry, auto-compact) and messages queued while the agent was working land in the same run.

## Tunables

Constants in `extensions/thinking-collapse/index.ts`:

| Constant | Default | Effect |
|---|---|---|
| `HIDDEN_THINKING_LABEL` | `""` | Label of the hidden thinking block. Empty — the block is not drawn, and the thinking time is in the summary. |
| `FOOTER_TIMER` | `true` | Live `● 17s · 2 tools` counter in the footer while the agent works. It also triggers the repaint once a second. |
| `TICK_MS` | `1000` | Update interval. |
| `FIX_NON_LATIN_LAYOUT` | `true` | Fixes Ctrl / Alt + letter on a Russian layout. |

## Limitations

- The agent's text between steps ("Let me look at the file…") stays visible, as in Claude Code. The extension can't restructure the transcript.
- `ctrl+t` and `ctrl+o` are independent pi toggles; the summary shows both keys as a hint, not the current state.

## Testing

```bash
node scripts/smoke.mjs
```

Loads the extension the way pi does (jiti with the module mapping), drives a fake session with thinking and three tools, and checks the summary line, hiding and expanding tools, restore after reload, and the Russian-layout key rewrite (through pi's real `matchesKey`). If pi isn't installed via Homebrew, set `PI_PACKAGE_DIR`.
