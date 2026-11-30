# Agent Manager: Design Plan

Status: milestones 1 (read-only overview), 2 (registry, roles, tree), 3 (communication) 4 (workstreams, status history, token readback, Open button) and 5 (timeline) done. Plan revised for reuse-first on 2026-11-28.

## 1. Goal

A local web app that shows all running coding agents and lets the user talk to them.

The app shows:

- All live agents, grouped by workstream (not by folder).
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

status_events   one row per status change (built, milestone 4)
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
- Agent to manager (built, milestone 4): an agent that starts a worker writes the worker's tokens with `herdr pane report-metadata <worker pane> --source agent-manager --token am_role=executor --token am_parent=$HERDR_PANE_ID`. The manager reads tokens from `agent.list` on each rescan. It adopts a value only when the value differs from what the manager last wrote on that pane and from the registry, so a stale token never undoes a change made in the web UI.
- `am_parent` accepts a herdr pane ID (`w1:p3`), a manager ID, or a snapshot key (`claude-app:local_<id>`, `codex-app:<thread id>`). A Claude app session finds its own key from `CLAUDE_CODE_HOST_SESSION_ID` (verified), so a Claude UI agent can name itself as the parent of a worker it starts.
- Verified 2026-11-28 (herdr 0.9.5): `agent.list` and `pane.get` return tokens, merged over all metadata sources (last write wins). Tokens belong to the pane, so they survive an agent restart, and a new agent in the same pane inherits them.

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

Open button (built, milestone 4):

- herdr agents: `agent.focus` on the pane, then the terminal app that runs a herdr client window is raised. With no herdr window open, the pane is only focused inside herdr.
- Claude app: `claude://code/continue?session=local_<id>` (route and ID format found in the app bundle).
- Codex (ChatGPT app): `codex://threads/<thread id>` (route found in the app bundle).
- Antigravity app: `open -a Antigravity`. Its per-conversation routes are not in the app bundle.
- Claude subagents open their parent session.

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

- The UI agent -> orchestrator link crosses from an app to herdr. A Claude app UI agent can write it itself: `--token am_parent=claude-app:$CLAUDE_CODE_HOST_SESSION_ID` on the orchestrator's pane (4.4). For Codex and Antigravity app sessions, whether the shell knows the thread or conversation ID is unconfirmed; until then the user sets the link in the web UI.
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
- The page shows one group per workstream, plus a "Not linked" group last. Folders do not group agents; each row shows its folder as a label (built 2026-11-29; replaced the milestone 4 project cards with lanes).
  - Why: one Antigravity thread can have several workspace folders, so it showed in several project cards. Agents started in `~` landed in a "~" card away from their real work.
  - Order: workstreams with a herdr agent first, then by latest activity in the group.
- Only a top-level user-interface agent starts a lane. Membership follows the parent chain. Messages do not change membership.

### 4.9a Following view (built after milestone 5)

- Default tab. One card per followed thread, keyed by registry agent id (table `follows`), never by project. Several followed threads in one project are independent cards.
- Suggestions: unfollowed agents with the `user-interface` role.
- Card: title, source, activity, worker summary, Open. Expanded: workers with the normal tree rows (panel, editor, Open), and the timeline scoped to the thread's subtree.
- Activity: Claude Desktop, Codex Desktop and Claude subagents show "last seen" only; their `active` status is not counted as working.
- All sessions: the earlier project view, plus search over all sessions and a Follow toggle per row. `PATCH /api/agents/:id` accepts an optional `followed` boolean.

### 4.10 Status history and timeline

- `status_events` gets a row when an agent's status changes (herdr events and app rescans). Rows older than 30 days are deleted (built, milestone 4).
- Timeline per workstream (same groups as the tree), last 24 hours by default. Each agent is a bar over its working periods, labeled with kind and role.
- The tree is the "now" view; the timeline is the "lately" view. A toggle switches between them.
- Built (milestone 5), with no chart library: `GET /api/timeline?hours=N` returns the status rows of the agents in the snapshot (plus each agent's status at the window start); `shared/timeline.ts` turns them into segments; the page draws them with plain positioned elements.
  - Windows: 1 h, 6 h, 24 h (default), 7 days. The choice and the Tree/Timeline toggle are kept per browser.
  - Solid bars: `working`, `blocked` (needs input), `active` (app session with activity in the last 10 min). Thin faint line: `idle` and `done`. Not drawn: `recent` and `unknown`.
  - Rows follow the tree order inside each workstream group. Agents with nothing to draw in the window are left out.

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
- The timeline shows only agents in the current snapshot. A herdr agent that has closed, or an app session older than `AM_MAX_AGE_HOURS`, drops out of the timeline even if it worked inside the window.
- Status is recorded only while the manager runs. A status lasts until the next recorded change, so a period when the manager was stopped shows as the last status before the stop.
- Following: followed sessions are exempt from `AM_MAX_AGE_HOURS`. Each app reader gets the native IDs of followed agents and reads them by ID (for Codex and Antigravity, one extra query on a short ID list). Workers below an old followed thread still follow the normal rules (Codex: open spawn edges always, finished ones only inside the window).
- Following: a followed agent that a reader cannot find is listed in the snapshot as `followedUnavailable` (id, source, kind, last known title, reason). The reason is an observation ("the Codex Desktop reader could not find this thread", or the reader's error); absence does not prove the session was archived, deleted or stopped. Archived Claude sessions, archived Codex threads and killed Antigravity conversations are not read, so they appear here. Every listed row can be unfollowed with `PATCH /api/agents/:id {"followed": false}`, including a follow row with no agent record.
- Following: a followed Claude subagent is read through its parent session. When the parent is an unarchived Claude Desktop session past `AM_MAX_AGE_HOURS`, the Claude app reader keeps that one session, matched by `cliSessionId` (the first part of the subagent's native ID `<session id>:<agent id>`); other old sessions are not kept. Open on the subagent then opens the parent session. A subagent whose parent is archived, or is a Claude agent in a herdr pane that has closed, is not read and is listed in `followedUnavailable`.
- Following: the thread timeline uses the window chosen in All sessions (default 24 h); there is no window control on the card.
- herdr pane tokens stay on the pane. A new agent started in a pane inherits the old agent's `am_role` and `am_parent` until someone changes them.
- herdr's own screen detection decides the status of known kinds (for example `claude`). A fake test agent cannot report `working`; status history was verified with a real Claude agent instead (see the milestone 4 verification notes in section 8).

## 7. Stack

TypeScript on Node 24+ (native type stripping, built-in `node:sqlite`), React and Vite for the UI, Vitest for tests. No CLI package.

## 8. Milestones

1. Done. Read-only overview of herdr agents and Claude, Codex and Antigravity app sessions.
2. Done. Registry, roles, native and declared parent links, tree view, herdr token mirror.
3. Done. Agent panel: live output, send box, web-UI message log.
4. Done. Workstreams and status history. Group project cards by workstream (role-based, 4.9). Record status changes. Read herdr tokens back as parents and roles (4.4). Open button (4.6).
   Verification notes (2026-11-28):
   - Token readback, UI-wins rule and `agent.focus`: verified in an isolated herdr session with the test manager on port 7778.
   - Status history, herdr: verified live with a real Claude agent (Haiku) in an isolated session. Recorded `unknown -> idle -> working -> done`, and `blocked` for an agent stopped at the folder-trust prompt (the prompt was cancelled, not answered).
   - Status history, apps: verified live in the real registry (a Codex thread `active -> recent -> active`, a Claude app session `active -> recent`).
   - Open, Claude app: link sent; the app logged no rejection. The target was the session already in front, so no visible change.
   - Open, Codex app: the server sent `codex://threads/<id>` and macOS `open` accepted it. Gap: this session has no screen access, so whether the right thread appeared was not seen.
   - Open, herdr: pane focus verified; raising the terminal app was not tested, because no herdr window was open.
5. Done. Timeline view (4.10). Verified in headless Chrome against the live registry: 24 h and 1 h windows, workstream lane, bars matching the recorded status rows.
6. Agent skill file (4.1 item 3), plus the communication tests in docs/comms-research.md section 5. No new code expected.
7. UI host trial. Run the same task with the Claude app, Codex app and Antigravity app as the main UI agent. Compare: sending, result return, image and visualization display, effort for the user.
8. Remote machines. Add agents from saved herdr machines (for example wright and babel) with `--machine`.

## 9. Open questions

- Can a Codex or Antigravity app session learn its own thread or conversation ID from its shell? (Claude: yes, `CLAUDE_CODE_HOST_SESSION_ID`.)
- Does `codex://threads/<id>` show the right thread? The link is sent and accepted (milestone 4 notes), but no screen check was possible. Subagent threads are untested.
- Is a prompt-submit hook needed after the UI host trial?
