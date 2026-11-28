# Agent Manager: Design Plan

Status: milestones 1 (read-only overview), 2 (registry, roles, tree) and 3 (communication) done. Date: 2026-11-28.

## 1. Goal

A local web app that shows all running coding agents and lets the user talk to them.

The app shows:

- All live agents, grouped by project.
- A tree of which agent directs which agent.
- The role of each agent (for example: orchestrator, user interface, executor).
- The live status of each agent.

The app lets the user send a prompt to an agent and read its output. Terminal agents are controlled through herdr. User-interface agents run in their desktop apps (see 4.7).

## 2. What herdr provides

Verified against herdr 0.9.5 (API protocol 22). The server socket on this Mac is `~/.config/herdr/herdr.sock`. The full schema is available from `herdr api schema --json`.

| Need | herdr API |
|---|---|
| List agents | `agent.list`: pane ID, agent kind, status, cwd, workspace and tab IDs, title, session ID |
| Live updates | `events.subscribe`: `pane_agent_status_changed`, `pane_created`, `pane_closed`, `agent_prompted`, `layout_updated` |
| Send a message | `agent.prompt` (refuses with `agent_blocked` when the agent shows an approval dialog) |
| Read output | `agent.read` |
| Wait for state | `agent.wait` |
| Start an agent | `pane.split` and then `agent.start` |
| Labels on a pane | `pane.report_metadata`: title, display agent, up to 16 tokens (key/value strings) |
| Remote servers | `--machine <label>` forwards API calls to a saved SSH machine |

Agent status values: `idle`, `working`, `blocked`, `done`, `unknown`.

## 3. What herdr does not provide

1. Tree edges. herdr does not record which agent started or directs another agent. The `agent_prompted` event names the receiver only, not the sender.
2. Roles. herdr has no role field.
3. A message log. herdr does not keep a history of prompts.

Because of this, the manager must record the tree, the roles, and the messages itself. Do not infer the tree from pane titles. Inferred edges will be wrong.

## 4. Design

### 4.1 Components

1. Backend (one process).
   - Keeps one connection to the herdr socket and subscribes to events.
   - Owns the registry (SQLite).
   - Serves the web UI and a small HTTP/WebSocket API.
2. Web UI.
   - Project groups, agent tree, status badges, role labels.
   - Agent detail panel: recent output, send box.
3. Spawn helper CLI (`am`).
   - Used by agents to start child agents.
   - Writes the parent edge and the role to the registry.
   - Given to agents as a skill.
4. MCP server (`am-mcp`).
   - Tools: `send`, `read`, `status`, `wait_result`.
   - Installed in the Claude app, the ChatGPT app (Codex) and the Antigravity app, so UI agents in all three use one interface.
   - Logs every send in the registry.

### 4.2 Registry data model

```
agent
  id            manager ID (stable)
  source        herdr | claude-app | codex-app
  external_id   claude-app: sessionId; codex-app: thread ID; herdr: null
  machine       "local" or herdr machine label (herdr only)
  pane_id       current herdr pane ID (herdr only; changes when a pane moves)
  agent_session herdr agent_session.value, or the Claude CLI session ID
  kind          claude | codex | agy | ...
  name          herdr live agent name, if set
  project       cwd at registration
  role          enum (see 4.3)
  role_note     free text
  parent_id     agent.id of the directing agent, or null
  parent_source declared | codex-spawn | claude-subagent | agy-parent (see 4.9)
  created_at
  ended_at      set when the pane closes or the agent exits

message
  id
  from_agent_id null when the user sent it from the web UI
  to_agent_id
  text
  sent_at
  via           "web" | "am"
```

The tree is `parent_id` ("reports to"). The message log is a separate graph ("talks to"). An agent can receive messages from several agents and still has one parent.

### 4.3 Roles

Fixed list, plus free text in `role_note`:

- `user-interface`: talks to the user directly.
- `orchestrator`: splits work and directs other agents.
- `executor`: does an assigned task.
- `reviewer`: checks the work of other agents.
- `unassigned`: default for agents that the manager did not start.

### 4.4 Mirror to herdr

When the manager sets a role or parent, it also writes herdr pane tokens with `pane.report_metadata` (source `agent-manager`):

```
am_role=<role>   am_parent=<parent pane ID>   am_id=<manager ID>
```

This shows the roles in the herdr TUI too. The registry stays the source of truth. The tokens are display-only, and they are attached to the pane, not the agent.

### 4.5 Spawn flow (`am spawn`)

1. Read the caller pane from `HERDR_PANE_ID`.
2. `herdr pane split --current --direction <right|down> --cwd "$PWD" --no-focus`.
3. `herdr agent start <name> --kind <kind> --pane <new pane>`.
4. Write the new agent to the registry with `parent_id` = caller and the given role.
5. Write the herdr tokens.
6. Optionally send the first prompt with `am send` (logged).

`am send <agent> "<text>"` calls `agent.prompt` and writes a `message` row.

### 4.6 Open action

Each agent in the UI has an "Open" button. The target depends on the role:

- Role `user-interface`: open the agent in its dedicated desktop app (Claude app for `claude`, ChatGPT/Codex app for `codex`, Antigravity for `agy`). Reason: these agents show images and visualizations, which render better in the app.
- All other roles: focus the agent's pane in the herdr TUI (`agent.focus`) and bring the terminal window to the front.

The backend runs locally, so it can call `open` on macOS for both cases.

Installed URL schemes (from each app's Info.plist): `claude://` (Claude.app), `codex://` (ChatGPT.app). Not verified yet: whether either scheme can open one specific session. If not, the fallback is to open the app only.

Decision (2026-11-28): user-interface agents run in their desktop apps, not in herdr panes. See 4.7.

### 4.7 App-based agents (user-interface role)

herdr cannot see agents that run in a desktop app. The manager reads them from each app's local data instead. Findings from this Mac:

Claude app (Code tab):

- One JSON record per session in `~/Library/Application Support/Claude/claude-code-sessions/<account>/<org>/local_<id>.json`.
- Useful fields: `sessionId`, `cliSessionId`, `cwd`, `title`, `createdAt`, `lastActivityAt`, `isArchived`, `model`.
- The transcript is in `~/.claude/projects/<cwd-slug>/<cliSessionId>.jsonl`.
- Listing works by reading these files (read-only). The format is private and undocumented, so it can change with any app update. Keep this reader in one small module.
- Messaging: no local API was found. The `claude://` URL scheme exists, but its paths are not documented.

Codex (ChatGPT app):

- Correction (2026-11-28): the ChatGPT app runs its own private `codex app-server` over stdio. The shared daemon at `~/.codex/app-server-control/app-server-control.sock` serves only terminal `codex` sessions. The manager cannot send prompts to Codex app threads from outside.
- Listing: probably from rollout files in `~/.codex/sessions` (unconfirmed).
- Open: `codex://threads/<id>` (not tested).

Antigravity app:

- Conversations are in `~/.gemini/antigravity/conversations` (`.pb` files, private format).
- No documented local API. The manager cannot send prompts to it from outside.

Full findings and the test list: [docs/comms-research.md](docs/comms-research.md).

Communication model for user-interface agents:

- A user-interface agent is a caller. It sends work to herdr agents with the `am-mcp` tools or `am send` (both call `herdr agent prompt`). These talk to the herdr server socket, so they work from an app session (verified from the Claude app).
- Return path, per app:
  - Claude app: background `herdr agent wait` wakes the idle session when the result is ready (verified with a shell pane). If the orchestrator is a Claude Code agent, it can also reply with cross-session messaging (SendMessage); the UI session must set `crossSessionInbound: accept`.
  - Codex app and Antigravity app: no known outside wake. The UI agent calls `am-mcp` `wait_result` and waits in the same turn. For Codex, a Stop hook that blocks with a mailbox result may extend the turn (not tested).
- Main UI host is not decided. The goal is to try all three apps as the main UI agent and compare them. To make the comparison fair, give every app the same fallback for results that arrive while it is idle:
  - Mailbox: the manager stores each finished result for its UI agent.
  - Prompt hook: on the next user message, a hook adds the pending results to the prompt (Claude `UserPromptSubmit`, Codex `UserPromptSubmit`, Antigravity `PreInvocation` if it can add context; unconfirmed for Antigravity).
  - Web UI notice: the manager shows "result ready" on the UI agent, with its Open button, so the user knows to go back to that app.
- Default pattern: the user-interface agent talks to one orchestrator only. The orchestrator runs in a herdr pane (any agent kind) and passes the work to the other herdr agents. Results flow back the same way.

```
user <-> UI agent (desktop app)
             |  am send / herdr agent read
             v
         orchestrator (herdr pane, any kind)
             |  am spawn / am send
             v
         executors, reviewers (herdr panes)
```

- Benefits: the UI agent keeps a short context and needs to know only one agent name. Only one herdr agent receives prompts from outside herdr, so the message log has one entry point.
- In the tree, the orchestrator's `parent_id` is the UI agent. This is the one edge that crosses from an app source to herdr. `am spawn --parent <ui-agent-id>` must accept a manager ID, because a Claude app session has no herdr pane ID.
- The manager does not need to send prompts to a user-interface agent. The user talks to it in its app, through the Open button.
- No exception: Codex app threads cannot receive `turn/start` from outside (see the correction above).

### 4.8 Reconciliation

For app-based agents, rescan the app data on a timer (for example every 5 s) or on file change. Treat a session as live when `isArchived` is false and `lastActivityAt` is recent.

For herdr agents, on startup and on each event:

- A herdr agent with no registry row gets a new row with role `unassigned` and no parent.
- A registry row whose pane closed gets `ended_at`.
- Match rows by `agent_session` first, then by pane ID. Pane IDs change after `pane.move`. Use `.result.move_result.pane.pane_id` from the move event.

### 4.9 Tree

The UI shows a "reports to" tree of agents. Each agent has at most one parent. Messages ("talks to") are a separate overlay, added later; they do not change the tree.

Edge sources. Each edge records where it came from (`parent_source`):

| `parent_source` | Where the edge comes from | Notes |
|---|---|---|
| `declared` | Registry: `am spawn`, or the user assigns a parent in the UI | The only source for herdr-to-herdr edges and for the UI agent -> orchestrator edge. Wins over all other sources. |
| `codex-spawn` | `thread_spawn_edges` (parent_thread_id, child_thread_id, status) in `~/.codex/state_5.sqlite` | 491 rows on 2026-11-28. Child threads are in `threads` with a subagent `source`. |
| `claude-subagent` | `~/.claude/projects/<cwd-slug>/<session-id>/subagents/agent-<id>.jsonl` and `.meta.json` | Works for Claude app sessions (`cliSessionId`) and for Claude agents in herdr (herdr `agent_session`). |
| `agy-parent` | `parent_conversation_id` and `nesting_depth` in Antigravity `conversation_summaries` | Field exists; empty in all 75 rows on 2026-11-28. |

herdr records no parent links.

Rules:

- A native child (Codex child thread, Claude subagent, Antigravity child conversation) is shown only when its parent is shown. Finished children older than the age window (`AM_MAX_AGE_HOURS`) are hidden; running children always show. Codex keeps many edges `open` after the subagent stops (68 under one thread on 2026-11-28), so an open Codex child shows as `recent` unless it was active in the last 10 minutes.
- A top-level agent shows when it or any agent below it is live, so a live child keeps an old parent visible.
- Nodes with more than 8 children start collapsed. The user's collapse choices are kept in browser storage.
- A `declared` edge can point across sources (Claude app session -> herdr orchestrator). An edge whose parent is not in the snapshot is ignored, and the child is shown at the top level.
- Edges must not form a cycle. The registry rejects a declared edge that would create one.

View:

- Indented tree inside each project card. Children sit under the parent with a connector line; agents with no parent are top level.
- Each row shows a role badge (4.3) next to the kind badge. Native children default to role `executor`.
- Collapse and expand per node. A collapsed node shows its child count and the most urgent child status (`blocked` before `working` before others).
- An agent and its children can be in different projects. The child is shown under its parent, in the parent's project card, with its own project path as a small label.
- Later, if the indented tree gets too crowded: a node-and-arrow graph view of the same data.

### 4.10 Workstreams

A project can have several user-interface agents, one per line of work (for example "theory" and "application" in a research project). Each is the root of a workstream.

- A workstream is a user-interface agent plus every agent below it in the tree.
- New table `workstreams`: `id`, `project`, `name`, `ui_agent_id`, `created_at`. The user names a workstream when setting an agent's role to `user-interface` (default name: the agent's title).
- The project card groups trees by workstream, one lane per workstream. Agents outside every workstream go in an "unassigned" lane.
- An agent belongs to one workstream (through its parent chain) but can receive messages from any agent. Messages do not change membership.

### 4.11 Work across products

Goal: one user-interface agent spreads work over Claude, Codex and agy workers, so the user can use every subscription.

- The UI agent (or its orchestrator) chooses the worker kind for each task: `am spawn --kind <claude|codex|agy|...>` or `am send <existing worker>`.
- No usage tracking. When a product runs out of usage, the UI agent or the user switches: start a worker of another kind with the same task. The manager makes that one call and keeps the new worker in the same workstream.
- Each workstream can store a preferred kind order (for example codex, claude, agy) that `am spawn --kind any` uses.
- The tree and timeline show the kind of every worker, so the split across products is visible.

### 4.12 Status history and timeline

- New table `status_events`: `agent_id`, `status`, `at`. The backend writes a row when an agent's status changes (herdr events and app rescans). Rows older than 30 days are deleted.
- Timeline view per project: one lane per workstream, time left to right (default: last 24 hours). Each agent is a bar over its working periods, labeled with kind and role. Older activity fades.
- The tree stays as the "now" view; the timeline is the "lately" view. A toggle switches between them.

## 5. Security

The web UI can type into agent terminals. Anyone who can reach it can run code as the user.

- Bind to `127.0.0.1` only.
- Require a random token (written to a local file at first start) on every HTTP and WebSocket request.
- Do not answer approval dialogs from the UI without an explicit user click.

## 6. Known limitations

- Prompts that agents send with `herdr agent prompt` directly (not with `am send`) are not attributed to a sender and do not appear in the message log.
- Agents started outside `am spawn` have no parent until the user assigns one in the UI.
- Not tested yet: whether pane tokens survive an agent restart in the same pane.
- `idle` and `done` do not guarantee that the agent is at its prompt. Check `agent.get` before sending input.
- The Claude app session format is private. An app update can break the reader.
- The manager cannot start a new turn in a Codex or Antigravity app thread. Only the Claude app can be woken from outside, and only by a background wait it started itself or by a message from another Claude Code session.
- "Live" for a Claude app session is a guess from `lastActivityAt`. The files do not show whether a turn is running.

## 7. Stack (proposed)

TypeScript for the backend, the CLI, and the UI, so all three share one set of types. Generate the herdr types from `herdr api schema --json`.

- Backend: Node, a JSON client for the herdr unix socket, SQLite.
- UI: Vite and React, with a tree view.
- CLI: `am`, in the same package.

This choice can change before milestone 1 starts.

## 8. Milestones

1. Read-only overview. Connect to the herdr socket, list agents, subscribe to events, show agents grouped by project with live status. Also list Claude app sessions, Codex app threads and Antigravity app conversations. No registry yet.
2. Registry, roles and tree. SQLite, reconciliation, assign role and parent in the UI, mirror to herdr tokens. Read the native edges (Codex spawn edges, Claude subagents, Antigravity parents) and show the indented tree view (4.9).
3. Communication. Send box and output panel in the UI, message log.
4. Workstreams and status history (4.10, 4.12 data). Name workstreams, group project cards by workstream, record status changes.
5. Timeline view (4.12).
6. Spawn helper and UI bridge, across products (4.11). `am spawn --kind`, `am send`, `am-mcp`, plus skill files for orchestrators and UI agents. Run the tests in docs/comms-research.md section 5 first.
7. UI host trial. Run the same task with Claude app, Codex app and Antigravity app as the main UI agent. Compare: send works, result return (wake, in-turn wait, or mailbox), image and visualization display, effort for the user.
8. Remote machines. Add agents from saved herdr machines (for example wright and babel) with `--machine`.

## 9. Open questions

- Socket protocol details: confirm the request framing on `herdr.sock` before writing the client. Fallback: call the `herdr` CLI, which returns JSON.
- Pane token persistence (section 6).
- Whether roles should also be editable from inside herdr (read tokens back into the registry), or flow one way only.
- Deep links: can `claude://` or `codex://` open one specific session? If not, Open only brings the app forward.
- Antigravity: how to read its `.pb` conversation files for the overview.
