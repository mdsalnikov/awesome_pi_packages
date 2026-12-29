# Changelog

## [0.1.0] - 2026-12-29

- Initial release. The `subagent`, `subagent_send`, `subagent_wait`, and `subagent_stop` tools delegate atomic tasks to child `pi` processes.
- Dock under the input line and the panel (`ctrl+shift+a` or `/agents`) show every run with a live transcript; steer, stop, restart, or resume any of them.
- `ctrl+shift+m` sends the typed message right away while subagents keep working in the background.
- Built-in agents: `general`, `scout`, `researcher`, `reviewer`; project and user agents are discovered from markdown files.
- Runs are restored after `/reload` and can be continued through `subagent_send`.
