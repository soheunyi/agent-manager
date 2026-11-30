# Agent Manager

A local web page that shows the coding agents running on this Mac, grouped by workstream:

- Agents in herdr panes (live status from the herdr socket API).
- Claude desktop app sessions (Code tab).
- ChatGPT desktop app Codex threads.
- Antigravity desktop app conversations.

The page opens on **Following**: one card per main thread you follow (a Claude Desktop session, a Codex Desktop thread, an Antigravity conversation or a herdr agent). Each card shows the thread title, where it runs, its activity, a summary of the workers below it (working, needs input, seen in the last 10 minutes) and an Open button. Expand a card to see its workers (the 12 most urgent first) and a timeline for that thread only. "Needs input" shows on the card even when it is collapsed. Follow state is kept per thread in the registry, so two threads in the same project are followed and shown separately; the project name is shown as context.

Agents with the user-interface role that you do not follow are suggested below the cards. **All sessions** keeps the full project view below, with the search box covering every session (older ones included) and a Follow button on every row.

Claude Desktop and Codex Desktop report no run state, so for them the page shows "last seen" with the time of the last activity, never "working". herdr and Antigravity report a real state.

In All sessions, each project card shows a "reports to" tree. Parent links come from the apps (Codex subagent threads, Claude subagents, Antigravity child conversations) and from you: click an agent to set its role (user-interface, orchestrator, executor, reviewer) and who it reports to. Roles and parents set by you are kept in `~/.config/agent-manager/registry.db`. For herdr agents they are also shown in the herdr TUI as pane tokens (`am_role`, `am_parent`, `am_id`); panes you have not touched get no tokens.

Agents can also set these links themselves. An agent that starts a worker in herdr labels it with herdr's own command, and the manager adopts the labels:

```bash
herdr pane report-metadata <worker pane> --source agent-manager --token am_role=executor --token am_parent=$HERDR_PANE_ID
```

`am_parent` can be a herdr pane ID, a manager ID, or a snapshot key such as `claude-app:local_<id>` (a Claude app session finds its own ID in `CLAUDE_CODE_HOST_SESSION_ID`). A change you make in the web page wins over an older label.

The page groups agents by workstream, not by folder: each top-level user-interface agent is a group with everything that reports to it. The group name is the agent's note, else its title. Agents that report to no user-interface agent go to one "Not linked" group; set "Reports to" on a row to move it. Each row shows its folder as a small label (a child row only when its folder differs from its parent's).

Each row has an Open button. herdr agents are focused in herdr (and the terminal that shows herdr comes to the front). Claude app sessions and Codex threads open in their app with the app's own link. Antigravity has no link to one conversation, so the app opens. Claude subagents open their parent session.

Status changes are recorded in the registry (`status_events`, kept 30 days). The Timeline toggle at the top shows them per project and workstream over the last 1 h, 6 h, 24 h or 7 days: solid bars for working, needs input and app activity, a faint line for idle or done. Recording happens only while the manager runs, and agents that are no longer in the snapshot (closed herdr panes, old app sessions) are not shown.

Click a herdr agent to see its live output (refreshed every 2 s) and send it a prompt (Enter sends, Shift+Enter adds a line). Prompts are refused while the agent waits at an approval or question; answer those in its terminal. Every prompt is logged in the registry with its outcome. Agents in desktop apps cannot be read or prompted from here.

Milestones 1 to 5 are done. The design and later milestones are in [PLAN.md](PLAN.md).

## Run

Requires Node 24 or later (uses built-in TypeScript type stripping and `node:sqlite`) and a running herdr server.

```bash
npm install
npm run build
npm start
```

Open the URL that `npm start` prints. It contains the access token. The page keeps the token for the browser tab and removes it from the address bar.

## Settings

| Variable | Default | Meaning |
|---|---|---|
| `AM_PORT` | `7777` | Port on 127.0.0.1 |
| `AM_MAX_AGE_HOURS` | `24` | Hide app sessions and finished subagents with no activity for longer than this. Followed sessions are always read, whatever their age. |
| `AM_HERDR_SOCKET` | `~/.config/herdr/herdr.sock` | herdr server socket (for example a named test session) |
| `AM_REGISTRY` | `~/.config/agent-manager/registry.db` | Registry database file |

## Security

- The server binds to 127.0.0.1 only and rejects other `Host` headers.
- Every `/api` request needs the token in `~/.config/agent-manager/token` (created at first start, mode 0600). Delete the file and restart to rotate it.
- Changes (`PATCH /api/agents/:id`) accept the token only in the `Authorization` header, never in the URL.

## Status values

- herdr agents: `idle`, `working`, `blocked` (shown as "needs input"), `done`, `unknown`, from herdr.
- Antigravity app: `idle` or `working` from the app's run state. Idle for more than 10 minutes shows as `recent`.
- Claude and Codex apps: no run state is available. `active` means activity in the last 10 minutes, `recent` means older. This is a guess from the last activity time.

## Data sources

The app readers use private, undocumented local files. An app update can break them. Each reader is one file in `server/sources/`. When one fails, the other sources still show, and the header chip for that source shows "error".

## Develop

```bash
npm run typecheck
npm test
npm run dev:web
```

`dev:web` starts Vite with hot reload and proxies `/api` to the server on `AM_PORT`. Run `npm start` in another terminal.
