# Claude Tabs

**Run many Claude Code sessions side by side in your browser, with a notes panel on every tab and a color that tells you which session is waiting for you.**

![Claude Tabs: tabs colored by state (green = Claude is working, orange = waiting for you) and a notes panel](docs/screenshot.png)

*The screenshot uses sample data.*

## Why

Once you have 10 or 15 Claude Code sessions open at the same time, you lose track. What was this one doing? What did I ask the other one? Which of them is stuck waiting for my answer?

Claude Tabs puts every session in one window. Each tab has your own short notes next to it ("asked it to do X, waiting on Y"), and the tab color shows at a glance whether Claude is working or needs you.

## Features

- **Real terminals in tabs.** Every tab is a real PTY running `claude` (or a plain shell), rendered with xterm.js. Drag tabs to reorder, double-click to rename.
- **Notes per tab.** A side panel with autosaved notes for each session.
- **Status colors.** Green while Claude is working, orange when it is waiting for you. The signal comes from Claude Code hooks, not from guessing based on terminal output. Background shells and subagents that are still running keep the tab green. Colors and intensity are configurable.
- **Link a Slack thread (or any URL) to a tab.** Later, paste the same link into *Open link* and Claude Tabs reopens that session and resumes the conversation, instead of starting a new one.
- **Closed tabs are archived, not lost.** Reopen them from *Closed* and the conversation resumes with `claude --resume`.
- **Survives reboots.** Tabs, notes, links and order are saved to `~/.claude-tabs/state.json`. Conversations stay in Claude Code's own store.
- **Local only.** Listens on `127.0.0.1`, protected by a random token. Nothing is sent anywhere.
- **Quit button** that stops the server (after asking for confirmation).

## Quick start

Requirements: macOS (the only platform I have tested), Node.js (developed on Node 24) and the [Claude Code](https://docs.claude.com/en/docs/claude-code) CLI available as `claude` on your `PATH`.

```bash
git clone https://github.com/santicouce/claude-tabs.git
cd claude-tabs
npm install
npm start
```

Your browser opens with a one-time login URL. Click **+ Claude**, type where the session should start, and go.

## Starting a Claude session: paths and repo names

The **+ Claude** box accepts two kinds of input:

1. **A folder path**, such as `/Users/me/code/app` or `~/code/app`. Claude Tabs runs `claude` in that folder. This works out of the box.
2. **A repo name**, such as `backend`. This depends on a shell helper from my own setup, so read this part if you want it.

I keep all my repos under one parent folder and use a zsh function in `~/.zshrc` called `run`. Typing `run claude backend` finds the `backend` folder (exact name, or a unique prefix), `cd`s into it and starts Claude with my usual flags.

Claude Tabs copies that idea. When you type a name it:

- lists the folders inside `ANGLE_REPOS` (default `~/Developer/angle-health`) to autocomplete and to show where the name resolves;
- starts the session by running `run claude <name> <claude args…>` in an interactive zsh.

So **repo names only work if you have a `run` function that accepts `run claude <repo> [claude args…]`**. The tool passes the session flags (`--session-id` / `--resume`, `-n`, `--settings`) through to it, so your function must forward its remaining arguments to `claude`.

If you do not have one, you have two options. Use full paths, or add a minimal helper to your `~/.zshrc`:

```zsh
# usage: run claude <repo> [claude args...]
run() {
  local tool=$1 repo=$2; shift 2
  cd "$ANGLE_REPOS/$repo" || return
  command "$tool" "$@"
}
```

and start the server with your own repos folder:

```bash
ANGLE_REPOS=~/code npm start
```

I tested this exact snippet: with `ANGLE_REPOS` pointing at a folder that contains `myapp`, typing `myapp` started `claude` inside that folder.

## How the status colors work

Claude Tabs starts each session with `--settings` pointing at a small hooks file. These hooks are **added** to your own project and user hooks; they do not replace them. Each hook sends a local request to the server saying which tab it belongs to.

| Claude Code event | Tab state |
|---|---|
| `UserPromptSubmit`, `PostToolUse` | working (green) |
| `Stop`, `Interrupt` | waiting for you (orange) |

When Claude finishes a turn but still has a background shell or subagent running, the `Stop` event lists those tasks and the tab stays green. For shell tasks, Claude Tabs also checks that the process is really still alive. When the task finishes, Claude starts a new turn by itself and the tab turns orange once everything is done.

What I verified with real sessions: the events above fire as described, pressing Esc fires `Interrupt` but not `Stop`, and the background-task list appears in `Stop`.

What I could not verify: the `Notification` and `PermissionRequest` hooks (I could not trigger them). They are wired to turn the tab orange when Claude asks for permission, but treat that as untested.

## Security

- The server binds to `127.0.0.1` only.
- Access needs a random token stored in `~/.claude-tabs/token` (mode `0600`). The first visit sets an `HttpOnly`, `SameSite=Strict` cookie.
- Every state-changing request and every WebSocket checks the `Host` and `Origin` headers, so other websites open in your browser cannot talk to it.
- The hooks endpoint uses the token in a header instead of the cookie.

Remember that each tab is a real shell or a Claude session running with your permissions. Anyone who can reach the server and has the token can run commands as you. Do not expose the port.

## Limitations

- Only tested on macOS. `node-pty` ships prebuilt binaries for macOS and Windows only, so Linux would need a local build, and I have not tried it. The terminal theme and the `open` call at start are also macOS-oriented.
- Status colors only work for sessions started from Claude Tabs, because that is what injects the hooks.
- A long-lived background process (for example a dev server) keeps its tab green even when Claude is idle, since Claude Code still reports it as running.
- Early project, built for my own workflow. Expect rough edges.
- Unofficial. Not affiliated with or endorsed by Anthropic.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `4577` | Port to listen on (always on `127.0.0.1`) |
| `CLAUDE_TABS_DIR` | `~/.claude-tabs` | Where state, token and hooks file live |
| `ANGLE_REPOS` | `~/Developer/angle-health` | Folder whose subfolders are the repos you can type by name |
| `NO_OPEN` | unset | Set to `1` to not open the browser on start |

## How it works

A small Node server (`server.js`) spawns one PTY per tab with `node-pty` and bridges it to the browser over a WebSocket. The page (`public/`) renders each tab with xterm.js. State lives in one JSON file. There is no build step and no framework.

## License

[MIT](LICENSE)
