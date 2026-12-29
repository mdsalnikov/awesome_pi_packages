# subagents

An extension for [pi](https://pi.dev): the main agent delegates atomic tasks to subagents — separate `pi` processes with their own context — and you can see who is working right now, open any of them to watch what they do, and steer them along the way. The way it works in Antigravity and Claude Code.

```
┌ > find where the token is verified and write a test for it_ ────────┐
└──────────────────────────────────────────────────────────────────────┘
  ▸ ● scout-1  12s · read src/auth/session.ts     ↑↓ move · enter open · esc prompt
    ● general-2  3s · thinking 4s
    ○ researcher-3 queued, 1 ahead
    ✓ reviewer-4 done · 20s · 3 tools                             +2 more ↓
```

```
┏━ scout-1 ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━┓
┃                                                                   ┃
┃● scout-1 (scout)          running 12s · glm-5.4 · ↑3.2k ↓410 $0.004 ┃
┃Task: Find where the session token is verified: file, function, line  ┃
┃                                                                   ┃
┃ ↳ (task): Find where the session token is verified…                ┃
┃ ● Thinking 3s                                                     ┃
┃ ✓ read src/auth/session.ts 0s                                     ┃
┃ ⠿ grep "verifyToken" in src/api                                   ┃
┃                                                                   ┃
┃ctrl+t thinking · ctrl+o tools · i message · x stop · esc back      ┃
┗━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━┛
```

## Features

- **Delegation.** The `subagent` tool: one atomic task — one subagent. Several calls in one message run in parallel — as many as you need, with no limit; several `researcher` runs with different tasks is perfectly normal. By default a call waits for the result; with `wait: false` the subagent works in the background.
- **The main agent doesn't get stuck.** While subagents work, you can talk to the main agent. As in pi, `enter` queues the message — it arrives after the current step. `ctrl+shift+m` is "send now": the typed text (and everything in the queue) goes out immediately, the wait for the subagents is cut short, the agent answers, and the subagents keep working in the background.
- **Background results wake the agent.** The model can start subagents with `wait: false` and end its turn — you are free. When a background subagent finishes while the agent is idle, its result starts a new turn by itself (like task-notification in Claude Code). A busy agent gets the result at the start of the next user turn or through `subagent_wait`.
- **Messaging a running subagent.** `subagent_send` delivers a message while it works: `steer` — change course after the current step, `followUp` — add a task to the current one. A finished subagent is resumed in its own session, with all of its accumulated context.
- **Results.** `subagent_wait` waits and returns the results (or a state snapshot on timeout — what every subagent is doing right now); `subagent_stop` interrupts. A result the model already received through a tool is not delivered twice.
- **Model instructions.** A `<subagents>` section is added to the system prompt: when to hand a task to a subagent rather than do it yourself, how to phrase the task, how to run in the background, and which agent is for what. Short rules go into the tool's `promptGuidelines`.
- **Dock under the input line** — like the Antigravity CLI. The list of subagents sits right under the prompt: running on top, recently finished (10 minutes) below; four rows, the rest scroll. `↓` from the prompt enters the list, `↑` `↓` move, `enter` opens the panel on the run, `esc` returns to the prompt; clicking a row opens the run too.
- **Panel.** `ctrl+shift+a` or `/agents` open the panel: Running, Finished, Available. Any run shows a live transcript (thinking, text, tool steps, messages); from the panel you can steer, stop, restart, launch an agent by hand, and hand a result to the main agent. The panel takes almost the whole screen (95% width, full height minus margins) in every view — a terminal can't blur the chat behind an overlay, so the panel covers it.
- **Restore.** Run outcomes are written to the session, so after `/reload` the panel shows finished runs, their transcripts are read from the children's session files, and they can be continued through `subagent_send`.

## Controls

| Key | Action |
|---|---|
| `ctrl+shift+a`, `/agents` | Open / close the panel (in a pty terminal the combo may not come through — then use the command) |
| `ctrl+shift+m` | **Send now**: the typed message goes out immediately, the queue follows it; the wait for subagents is cut short, they keep working in the background. The key is configurable via `PI_SUBAGENTS_SEND_NOW_KEY` |
| `↓` (in the prompt) | Enter the subagent list under the input line — the editor hands over the arrow when it doesn't need it (cursor on the last line, no autocompletion, no history paging) |
| `↑` `↓` (in the list) | Move through the list, more than four rows — scrolling; `↑` above the first row returns to the prompt |
| `enter` (in the list) | Open the panel on the selected run; `esc` — back to the prompt; any other key — back to the prompt and typed there |
| Click on a list row | Open that run |
| `↑` `↓`, `enter` (in the panel) | Select / open a run or launch the selected agent |
| `i` | Message a subagent: to a running one — steer (`alt+enter` — follow-up), to a finished one — continue its session |
| `x` | Interrupt the selected run |
| `r` | Restart a finished run |
| `m` (in a run view) | Hand the subagent's result to the main agent |
| `ctrl+t`, `ctrl+o` (inside a view) | The subagent's thinking / tool arguments and results — local view toggles, they don't change the main transcript's state |
| `esc` | Back / close (doesn't interrupt the subagents' work) |

While the agent is waiting for subagents, `enter` behaves as it always does in pi: the message is queued and arrives when the current tool batch completes — that is, when the subagents finish. `alt+enter` is a follow-up; it waits for the agent to finish working. `ctrl+shift+m` doesn't wait: the wait returns to the model with a "the user sent a message right away" note, the agent answers, and then either waits again (`subagent_wait`) or ends its turn and the results arrive on their own.

Why not `ctrl+m`: pi-tui reads a raw `enter` as `ctrl+m` in any mode (in old terminals it's the same byte), so a `ctrl+m` shortcut would swallow every `enter`. In a terminal without the Kitty / modifyOtherKeys protocol, `ctrl+shift+m` degrades to a plain `enter` — that's safe; for such a terminal set another key, for example `PI_SUBAGENTS_SEND_NOW_KEY=alt+m`.

`Escape` in the main editor interrupts the main run — a blocking subagent stops with it; background ones keep running (stop them with `x` in the panel or `subagent_stop`).

## Tools

| Tool | Parameters | What it does |
|---|---|---|
| `subagent` | `agent`, `task`, `wait?` (default `true`), `cwd?`, `model?` | Launch. `wait: false` — in the background, returns a `runId` (`scout-1`) |
| `subagent_send` | `runIds[]`, `message`, `mode?: steer \| followUp` | Message a running subagent (steer / follow-up) or continue a finished one. Returns what the subagent is doing right now |
| `subagent_wait` | `runIds?`, `timeoutMs?` | Waits for results; on timeout (or with `timeoutMs: 0`) — a state snapshot |
| `subagent_stop` | `runIds[]` | Stop, return the partial output |

`steer` is delivered after the child's current tool batch, before its next step. If the child is stuck in a long tool, the message waits; for an immediate effect — `subagent_stop`, then `subagent_send`.

## Agents

Definitions are markdown with frontmatter (`name`, `description`, optional `tools`, `model`) and the system prompt in the body:

```markdown
---
name: scout
description: Fast targeted lookups in a codebase (where is X, who calls Y, which file defines Z); cheap and quick, returns short facts with file and line references
tools: read, grep, find, ls
---

You are a scout. …
```

Where they come from (the nearest one overrides a same-named one further away): the package's built-ins (`general`, `scout`, `researcher`, `reviewer`), `~/.pi/agent/agents/*.md`, the project's `.pi/agents/*.md` — only if the project is trusted. Model and thinking are inherited from the parent unless set; tools are inherited from the parent (minus our four) when the definition has no `tools`.

## How it works

- **Child.** A `pi --mode rpc` process (the same CLI the parent runs with; overridden by `PI_SUBAGENTS_PI`). Isolated context, all of the user's extensions and settings, its own agent system prompt via `--append-system-prompt`, sessions in `~/.pi/agent/sessions/subagents/`. RPC events (thinking and text deltas, tool calls, `agent_settled`) become the transcript read by the widget, the panel, and the tool results.
- **Depth.** Children start with `PI_SUBAGENTS_DEPTH=1` and register nothing from this package: subagents don't spawn subagents.
- **Concurrency.** No limit: as many calls in one message, that many children start. `PI_SUBAGENTS_MAX_CONCURRENT=<n>` brings back a ceiling — the rest queue and start as a slot frees up.
- **Waiting and "now".** pi only delivers a steer after the whole tool batch completes, and our waits are the longest part of it. `ctrl+shift+m` completes them (`registry.interruptWaits`): the tools return a snapshot with a note, the batch closes, the queue gets through. The interrupted blocking run becomes a background one: its result arrives as a background one would.
- **Wake-up.** A background run that finished while the agent is idle starts a turn with the results after 1.5 s (so that neighbours in the queue make it too) (`pi.sendMessage` with `triggerTurn`). A busy agent isn't disturbed: `subagent_wait` or the next user turn.
- **Dock.** A `belowEditor` widget renders the list (a four-row window follows the selection). The editor is replaced with a `DockEditor` — a `CustomEditor` subclass with all of pi's keys — that hands `↓` to the dock when it doesn't need it itself, and while the dock has focus handles `↑` `↓` `enter` `esc` itself. If another extension also replaces the editor, the one loaded last wins: then the arrow entry isn't available, and the panel is at `ctrl+shift+a`.
- **Keep-alive.** A finished child lives for another 5 minutes (`KEEP_ALIVE_MS`) — a follow-up message goes out instantly, with a warm prompt cache; after that the process exits, and the next message brings it back from the session file (`pi --session`).
- **Usage accounting.** Every token is counted once: what the model got through a tool result travels with it, the rest (background and manual runs, the work after an interruption) goes through `pi.appendUsage` (visible in the footer, `/session`). The ledger tracks how much was already handed over per run, including continuations after a resume.
- **Delivery.** Summary `subagents/run` entries are written to the parent's session at the end of each run segment, `subagents/delivered` — when the result has reached the model (via `subagent_wait`, a wake-up, or mixing in at the start of a user turn). A result collected through `wait` is not delivered twice; at the start of a turn, `before_agent_start` mixes in only those the model hasn't received yet.
- **Diagnostics.** `PI_SUBAGENTS_DEBUG=<file>` writes every record in both directions between the parent and the children.

Environment variables: `PI_SUBAGENTS_SEND_NOW_KEY` (the "send now" key, default `ctrl+shift+m`), `PI_SUBAGENTS_MAX_CONCURRENT` (ceiling on parallel children, unlimited by default), `PI_SUBAGENTS_PI` (path to `pi` for children), `PI_SUBAGENTS_DEBUG`.

## Compatibility with thinking-collapse

Both extensions work together:

- thinking-collapse hides all tool rows — ours included: live state is shown by the dock under the input line and the panel, and `subagent*` rows are visible with `ctrl+o`, like the rest.
- We don't touch the footer (thinking-collapse has its own status key; our indicator is the dock under the input line). We don't listen to input globally: only the editor (a `CustomEditor` subclass) and its `↓`.
- We don't intercept `ctrl+t` and `ctrl+o`; inside the panel they are local toggles of the subagent view. thinking-collapse listens to raw input via `onTerminalInput` — that doesn't interfere with our editor.
- Key hints in tool rows go through `keyText()`; thinking-collapse's fix for the Russian layout also fixes `ctrl+shift+a` along the way.
- Load order doesn't matter (thinking-collapse doesn't replace the editor).

## Install

```bash
pi install npm:subagents       # writes to ~/.pi/agent/settings.json
pi install /path/to/subagents  # from a local clone
pi -e /path/to/subagents       # try once, without saving to settings
```

No dependencies: pi supplies everything, and TypeScript is loaded through jiti without a build step.

## Testing

```bash
node scripts/smoke.mjs              # no model: a fake RPC child, 116 checks
python3 scripts/tui-check.py        # real pi and a model, in a pseudo-terminal
```

Smoke loads the extension the way pi does (jiti with the module mapping), starts a fake `pi --mode rpc` (`scripts/fake-pi.mjs`: default / slow / fail / text-only scenarios, command log) and checks: launching, background launch, `wait` with a timeout, steer, stop, continuing a finished run (live child and respawn via `--session`), result delivery and waking an idle agent, "send now" (queue by default, cutting the wait short, background, usage without double counting, the key doesn't swallow `enter`), 5 in parallel with no limit and a limit via env, the dock under the input line (row order, `↓` enters, `enter` opens, `esc` returns, multi-line prompt, scrolling, click), the panel (list, launch by hand, live view, thinking, tools, steer from the user, handing over a result, 95% width at full height), interruption by the parent, restore after `/reload`, shutdown. If pi isn't installed via Homebrew, set `PI_PACKAGE_DIR`.

`tui-check.py` drives real pi with a model in a pseudo-terminal: the dock under the input line (`↓`, `enter` — the run panel), `/agents`, "send now" while a subagent is working (the agent answers, the subagent keeps working), and the final result.

## Limitations

- Nested subagents are disabled (`MAX_DEPTH = 1`).
- A child can't ask the parent mid-run (a return channel is planned: `ask_parent` on the child, `replyTo` on `subagent_send`).
- Messages from the panel don't land in the parent's transcript; the model learns about them from the result of `subagent_wait`.
- Subagent text in the panel is rendered as markdown; thinking only with `ctrl+t`.
