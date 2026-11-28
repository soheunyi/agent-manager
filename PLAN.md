# Agent Manager: Design Plan

Status: milestones 1 (read-only overview), 2 (registry, roles, tree) and 3 (communication) done. Plan revised for reuse-first on 2026-11-28.

## 1. Goal

A local web app that shows all running coding agents and lets the user talk to them.

The app shows:

- All live agents, grouped by project and by workstream.
- A tree of which agent directs which agent.
- The role of each agent (for example: orchestrator, user interface, executor).
- The live status of each agent, and recent activity over time.

The app lets the user send a prompt to a herdr agent and read its output. User-interface agents run in their desktop apps (see 4.6).

## 2. Principle: reuse first

Write as little code as possible. Use what herdr, Claude, Codex and Antigravity already provide.

- Agents start, prompt, read and wait for other agents with the `herdr` CLI. The manager adds no CLI and no MCP server for this.
- Agents record parent and role with one existing herdr command (`herdr pane report-metadata`). The manager reads these back.
- Within one product, agents use that product's own subagents (Claude subagents, Codex spawned threads). herdr is used to cross products, for example a Claude agent handing work to a Codex agent.
- Results come back through each product's own mechanisms (4.7).
- The manager's own code is limited to what no tool provides: the overview page, the tree, roles, workstreams and the timeline.

Trade-off: prompts that agents send to each other with `herdr agent prompt` are not logged by the manager. herdr keeps no message history. Only prompts sent from the web UI are logged.

## 3. What herdr provides

Verified against herdr 0.9.5 (API protocol 22). Socket: `~/.config/herdr/herdr.sock`, newline-delimited JSON (`{"id","method","params"}`). Schema: `herdr api schema --json`.

| Need | herdr API / CLI |
|---|---|
| List agents | `agent.list`: pane ID, agent kind, status, cwd, workspace and tab IDs, title, session ID |
| Live updates | `events.subscribe` (per-pane `pane.agent_status_changed` needs a `pane_id`) |
| Send a message | `agent.prompt` (refuses with `agent_blocked` at an approval dialog) |
| Read output | `agent.read` (socket source name `recent_unwrapped`; the CLI flag is `recent-unwrapped`) |
| Wait for state | `agent.wait` / `herdr agent wait` |
| Start an agent | `pane.split`, then `agent.start --kind <kind>` |
| Focus an agent | `agent.focus` |
| Labels on a pane | `pane.report_metadata`: up to 16 tokens per report (key/value strings) |
| Remote servers | `--machine <label>` |
| Agent instructions | `herdr --skill` prints herdr's own agent skill |

Agent status values: `idle`, `working`, `blocked`, `done`, `unknown`.

herdr does not provide: parent links between agents, roles, or a message log.

## 4. Design

### 4.1 Components

1. Backend (one Node process, built).
   - One subscription connection to the herdr socket; rescans app data every 5 s.
   - Registry (SQLite): stable agent IDs, roles, parents set in the UI, web-UI message log, status history.
   - Serves the web UI, a small HTTP API, and SSE updates.
2. Web UI (built).
   - Project cards, agent tree, status and role badges, agent panel with output, send box and role editor.
3. Agent skill file (documentation, no code; milestone 6).
   - Tells orchestrators and UI agents how to use the herdr CLI for this setup: start a worker of any kind, record parent and role with `report-metadata`, send, wait, read.
   - Builds on `herdr --skill` instead of repeating it.

### 4.2 Registry data model

```
agents
  id            manager ID (stable UUID)
  source        herdr | claude-app | codex-app | agy-app | claude-subagent
  external_id   native ID for app sources and subagents; null for herdr
  agent_session herdr agent session ID (Claude: the Claude Code session ID)
  pane_id       current herdr pane ID (herdr only; changes when a pane moves)
  kind          claude | codex | agy | ...
  role          see 4.3
  role_note     free text; for a user-interface agent, the workstream name
  parent_id     parent set in the UI or by herdr token (4.4), or null
  created_at, last_seen_at, ended_at

messages        prompts sent from the web UI
  id, from_agent_id (null = the user), to_agent_id, text, sent_at, via, outcome, error

status_events   (milestone 4)
  agent_id, status, at
```

### 4.3 Roles

- `user-interface`: talks to the user directly. Its note is the workstream name (4.9).
- `orchestrator`: splits work and directs other agents.
- `executor`: does an assigned task. Default for native subagents.
- `reviewer`: checks the work of other agents.
- `unassigned`: default for everything else.

### 4.4 herdr pane tokens (two-way)

Tokens on a herdr pane, source `agent-manager`:

```
am_role=<role>   am_parent=<parent pane ID or manager ID>   am_id=<manager ID>
```

- Manager to herdr (built): when the user sets a role or parent in the UI, the manager writes the tokens. Panes the user has not touched get none.
- Agent to manager (milestone 4): an agent that starts a worker writes the worker's tokens with `herdr pane report-metadata <worker pane> --source agent-manager --token am_role=executor --token am_parent=$HERDR_PANE_ID`. The manager reads tokens on each rescan and adopts values that differ from what it last wrote.
- To check in milestone 4: that `agent.list` or `pane.list` returns tokens, and whether tokens survive an agent restart in the same pane.

### 4.5 Spawn flow (herdr CLI only)

An orchestrator or UI agent starts a worker:

1. `herdr pane split --current --direction <right|down> --cwd "$PWD" --no-focus` (from a herdr pane), or `herdr workspace create` / an existing pane (from an app session, which has no pane).
2. `herdr agent start <name> --kind <claude|codex|agy|...> --pane <new pane>`.
3. `herdr pane report-metadata <new pane> --source agent-manager --token am_role=executor --token am_parent=<own pane ID>`.
4. `herdr agent prompt <name> "<task>" --wait`, then `herdr agent read <name>`.

When a product runs out of usage, the agent repeats step 2 with another `--kind`. No usage tracking.

### 4.6 App-based agents and the Open action

User-interface agents run in their desktop apps, not in herdr panes (decision 2026-11-28). The manager reads them from each app's local data (built, milestone 1):

- Claude app: one JSON record per session in `~/Library/Application Support/Claude/claude-code-sessions/<account>/<org>/local_<id>.json`.
- Codex (ChatGPT app): `threads` table in `~/.codex/state_5.sqlite`, originator `Codex Desktop`. The app runs a private app-server; the manager cannot send prompts to app threads.
- Antigravity app: `conversation_summaries` in `~/.gemini/antigravity/conversation_summaries.db` (open with `immutable=1`). No local API.

All three formats are private and can change with an app update. Each reader is one file in `server/sources/`.

Open button (milestone 4):

- herdr agents: `herdr agent focus <pane>`.
- App agents: the app's own link where one exists (`codex://threads/<id>`, not tested; `claude://` paths unknown), else `open -a <app>`.

### 4.7 Communication between UI agents and herdr agents

- Send: the UI agent runs `herdr agent prompt` in its shell tool. Verified from the Claude app.
- Return, per app, with existing features only:
  - Claude app: a background `herdr agent wait <worker>` wakes the idle session when the worker finishes (verified with a shell pane). If the worker is a Claude Code agent, it can also reply with Claude's built-in cross-session messaging; the UI session must set `crossSessionInbound: accept`.
  - Codex app and Antigravity app: a blocking `herdr agent wait` in the shell tool, inside the same turn. No outside wake.
- Default pattern: one UI agent talks to one orchestrator in herdr; the orchestrator starts and directs workers of any kind.

```
user <-> UI agent (desktop app)
             |  herdr agent prompt / wait / read
             v
         orchestrator (herdr pane, any kind)
             |  herdr agent start --kind ... / prompt / wait
             v
         workers (herdr panes; claude, codex, agy)
```

- The UI agent -> orchestrator link crosses from an app to herdr. The UI agent has no pane ID, so the user sets this link in the web UI. (If an app session can learn its own session ID, the UI agent could write `am_parent` itself; unconfirmed.)
- Optional later, only if the UI host trial shows the need: a prompt-submit hook that adds finished results to the next user message (Claude and Codex `UserPromptSubmit`).

Full findings: [docs/comms-research.md](docs/comms-research.md).

### 4.8 Tree

Each agent has at most one parent. Edge sources (`parent_source`):

| Source | From | Notes |
|---|---|---|
| `declared` | Registry: set in the web UI, or read from herdr tokens (4.4) | The only source for herdr-to-herdr and app-to-herdr edges. Wins over native edges. |
| `codex-spawn` | `thread_spawn_edges` in `~/.codex/state_5.sqlite` | Codex keeps many edges `open` after the subagent stops. |
| `claude-subagent` | `~/.claude/projects/<cwd-slug>/<session-id>/subagents/` | For Claude app sessions and Claude agents in herdr. |
| `agy-parent` | `parent_conversation_id` in Antigravity summaries | Field exists; unused so far. |

Rules (built):

- A native child shows only when its parent shows. Finished children older than `AM_MAX_AGE_HOURS` are hidden.
- A top-level agent shows when it or anything below it is live.
- Nodes with more than 8 children start collapsed.
- A parent missing from the snapshot is ignored; the child shows at the top level. Cycles are rejected on write and ignored on display.

### 4.9 Workstreams

A project can have several user-interface agents, one per line of work (for example "theory" and "application").

- A workstream is a `user-interface` agent plus everything below it in the tree. Its name is the agent's role note (default: the agent's title). No new table.
- The project card shows one lane per workstream, plus an "unassigned" lane.
- Membership follows the parent chain. Messages do not change membership.

### 4.10 Status history and timeline

- `status_events` gets a row when an agent's status changes (herdr events and app rescans). Rows older than 30 days are deleted.
- Timeline per project: one lane per workstream, last 24 hours by default. Each agent is a bar over its working periods, labeled with kind and role.
- The tree is the "now" view; the timeline is the "lately" view. A toggle switches between them.

### 4.11 Reconciliation (built)

- App sessions: rescan every 5 s.
- herdr agents: match by agent session ID, then by live pane ID with the same kind. Unseen herdr rows get `ended_at` only when herdr was read successfully.

## 5. Security

The web UI can type into agent terminals. Anyone who can reach it can run code as the user.

- Bind to `127.0.0.1` only and reject other `Host` headers.
- Token on every API request; changes accept the token only in the `Authorization` header.
- Never answer approval dialogs from the UI. Blocked agents are refused with a clear reason.

## 6. Known limitations

- Agent-to-agent prompts are not logged (section 2).
- Agents started without step 3 of 4.5 have no parent until the user sets one in the UI.
- `idle` and `done` do not guarantee that the agent is at its prompt.
- App session formats are private. An app update can break a reader.
- The manager cannot start a turn in a Codex or Antigravity app thread. Only the Claude app can be woken, by its own background wait or by another Claude Code session.
- "Live" for Claude and Codex app sessions is a guess from the last activity time.
- herdr ties a reported agent to the reporting process and checks the foreground process name against the agent kind. (Found while testing with a fake agent.)

## 7. Stack

TypeScript on Node 24+ (native type stripping, built-in `node:sqlite`), React and Vite for the UI, Vitest for tests. No CLI package.

## 8. Milestones

1. Done. Read-only overview of herdr agents and Claude, Codex and Antigravity app sessions.
2. Done. Registry, roles, native and declared parent links, tree view, herdr token mirror.
3. Done. Agent panel: live output, send box, web-UI message log.
4. Workstreams and status history. Group project cards by workstream (role-based, 4.9). Record status changes. Read herdr tokens back as parents and roles (4.4). Open button (4.6).
5. Timeline view (4.10).
6. Agent skill file (4.1 item 3), plus the communication tests in docs/comms-research.md section 5. No new code expected.
7. UI host trial. Run the same task with the Claude app, Codex app and Antigravity app as the main UI agent. Compare: sending, result return, image and visualization display, effort for the user.
8. Remote machines. Add agents from saved herdr machines (for example wright and babel) with `--machine`.

## 9. Open questions

- Do `agent.list` / `pane.list` return pane tokens, and do tokens survive an agent restart?
- Can an app session learn its own session ID, so a UI agent can write `am_parent` itself?
- Deep links: can `claude://` or `codex://` open one specific session?
- Is a prompt-submit hook needed after the UI host trial?
