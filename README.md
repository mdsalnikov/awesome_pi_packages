# awesome_pi_packages

![License: MIT](https://img.shields.io/badge/License-MIT-4c1.svg)
![pi](https://img.shields.io/badge/pi-1.10-8A2BE2)
![dependencies](https://img.shields.io/badge/dependencies-0-brightgreen)
![build](https://img.shields.io/badge/build%20step-none-brightgreen)

Extensions for [pi](https://pi.dev) that bring the Antigravity / Claude Code feel to the terminal: a quiet transcript and a fleet of subagents you can watch and steer.

| Package | What it does |
|---|---|
| [**thinking-collapse**](thinking_collapse/) | Collapses the agent's thinking and tool steps into one summary line above the answer. Review with `ctrl+t` and `ctrl+o`. |
| [**subagents**](subagents/) | Delegates atomic tasks to child `pi` processes with their own context. A dock under the prompt and a full-screen panel show who is running; steer, stop, or resume any of them. |

Both are plain TypeScript with zero dependencies and no build step — pi loads them through jiti and supplies everything they import. They are designed to work together, but each works on its own.

## Install

From npm:

```bash
pi install npm:thinking-collapse
pi install npm:subagents
```

From a local clone:

```bash
git clone https://github.com/mdsalnikov/awesome_pi_packages.git
pi install ./awesome_pi_packages/thinking_collapse
pi install ./awesome_pi_packages/subagents
```

`pi install` writes to `~/.pi/agent/settings.json`. Add `--local` to write to the project's `.pi/settings.json` instead, or use `pi -e <path>` to try a package once without saving it.

> [!NOTE]
> A git source (`pi install git:…`) installs a repository root, and this repository holds two packages side by side. Install them from npm or from a local clone.

## Previews

**thinking-collapse** — one line instead of a wall of steps:

```
> add validation to the form

✻ Worked for 1m 20s · thought 42s · 7 tools (read ×3, edit ×2, bash ×2)   ctrl+t thinking · ctrl+o steps

Added validation to src/form.ts: …
```

**subagents** — the dock under the prompt and the panel:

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

## Requirements

- Built and tested against pi 1.10. `subagents` uses `pi.appendUsage()`, which appeared in pi 1.8.
- A terminal. No Node build tooling and no npm dependencies.

## Development

Each package has a model-free smoke test that loads the extension the way pi does:

```bash
cd thinking_collapse && node scripts/smoke.mjs   # 31 checks
cd subagents && node scripts/smoke.mjs           # 116 checks
```

If pi isn't installed via Homebrew, point `PI_PACKAGE_DIR` at its package directory.

## License

[MIT](LICENSE)
