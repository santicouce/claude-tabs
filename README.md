# claude-tabs

A small local web app: real terminal tabs (PTY) running Claude Code, with a notes panel per tab.

- Per-tab notes and an optional link (e.g. a Slack thread). Paste the link later to reopen and resume the same session.
- `+ Claude` takes a repo name (same idea as a `run claude <repo>` shell function) or a path.
- Tab color shows state: working vs. waiting for you, driven by Claude Code hooks. Background shells and subagents count as working.
- Closed tabs are archived and can be reopened. State survives reboots (`~/.claude-tabs/state.json`).
- `Quit` stops the server.

## Run

```
npm install
npm start
```

Binds to `127.0.0.1:4577` only. Access uses a random token stored in `~/.claude-tabs/token`; the start script opens the browser with it.

Env vars: `PORT`, `CLAUDE_TABS_DIR` (data dir), `ANGLE_REPOS` (folder holding the repos that `+ Claude` resolves by name), `NO_OPEN=1`.

macOS only for now (Terminal-style theme, `open`, node-pty prebuilds).
