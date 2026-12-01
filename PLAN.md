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
- Antigravity app: `antigravity://open?project=<project_id>` (project from `conversation_summaries.project_id`), and the page names the chat to click; `open -a Antigravity` when there is no project ID. Checked 2026-12-01 in v2.36: the app's chat page is `/c/<conversation id>`, but its link handler accepts only `open` (project), `prompt`, sign-in and plugin links, so no outside link reaches one chat.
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

### 4.9 Workstreams (Phase 1 design, agreed 2026-11-30)

A workstream is a named line of work (for example "theory" and "application"). The user names it; the name does not change by itself.

- Threads: a workstream holds one or more top-level threads (for example a Claude Desktop thread and a Codex Desktop thread). A thread is in at most one workstream. Tables `workstreams` and `workstream_threads`.
- Joining: a top-level thread joins only when the user adds it in the page ("Add to…", or a new workstream from it). Nothing joins by folder or by itself.
- Workers: an agent below a thread in the "reports to" tree belongs to that thread's workstream. A spawned subagent joins through its parent link with no user action: Claude subagents, Codex subagent threads and Antigravity child conversations are linked by the apps; a herdr worker is linked when its agent writes the `am_parent` pane token (4.4). An unlabeled herdr worker stays in "Not linked"; it never joins by herdr tab.
- Main: one thread per workstream, marked with a star. It is only the target of the workstream's Open button. Switching Main moves nothing: all threads stay, and every worker keeps its parent. The first thread added becomes Main.
- Grouping: both tabs group by named workstream. Agents in no workstream go to one "Not linked" group, last. Folders never group agents; each row shows its folder as a label.
  - Why not folders: one Antigravity thread can have several workspace folders, and agents started in `~` land away from their real work.
- Workstreams replace Follow. The first tab lists the workstreams. Adding a thread to a workstream is how the user follows it. Workstream threads are read past `AM_MAX_AGE_HOURS`. Suggestions: user-interface threads in no workstream, with "Add to…".
  - The Follow code was removed (2026-11-30): the `follows` table is no longer created or read, and `PATCH /api/agents/:id` no longer accepts `followed`. An existing `follows` table stays in the database untouched; no data is converted or deleted.
- Drag: drop a worker on any agent to make it the worker's parent. If that agent is in another workstream, the worker and its workers move with it. Drop on "Not linked" to clear the declared parent. A drop that would make a cycle is refused (client and server).
- Task: each row shows the agent's latest task. Agents post it through the skill when they start or switch work (`POST /api/act/task`); the user can edit it on the row. A row with no posted task shows none.
- Handoff: a worker's current parent can hand it to another agent through the skill (`POST /api/act/handoff`). The manager makes one herdr delivery attempt to the new parent. On success the parent changes; on failure the attempt is logged and the old parent stays. Delivery is herdr only in Phase 1: a handoff to a Claude, Codex or Antigravity app thread fails, and the user moves the worker by drag.
- Messages: `POST /api/act/send` delivers through herdr only, one attempt, logged with outcome.
- Agent self-ID: herdr agents use `$HERDR_PANE_ID`; Claude app threads use `claude-app:$CLAUDE_CODE_HOST_SESSION_ID`; Codex threads use `codex-app:$CODEX_THREAD_ID`; Antigravity app threads use `agy-app:$ANTIGRAVITY_CONVERSATION_ID` (added 2026-12-01; verified the same day: an Antigravity app thread resolved `ME` to its own conversation ID through the skill).
- Skill: `plugin/skills/agent-manager/SKILL.md`, with ready curl commands, plus a section for a UI agent in a desktop app that directs an orchestrator through the herdr CLI. `npm run skill:install` (scripts/skill.ts) links it into `~/.claude/skills` and `~/.agents/skills` and installs `plugin/` as an Antigravity plugin with `agy plugin install` (a copy; checked 2026-12-01: install from a local folder works, and installing again replaces the copy). The token is read from `~/.config/agent-manager/token`. Risk: any process that reads the token can use the whole API, including typing into herdr panes. Agents already run as the user, so this adds little new exposure.

### 4.10 Status history and timeline

- `status_events` gets a row when an agent's status changes (herdr events and app rescans). Rows older than 30 days are deleted (built, milestone 4).
- Timeline per workstream (same groups as the tree), last 24 hours by default. Each agent is a bar over its working periods, labeled with kind and role.
- The tree is the "now" view; the timeline is the "lately" view. A toggle switches between them.
- Built (milestone 5), with no chart library: `GET /api/timeline?hours=N` returns the status rows of the agents in the snapshot (plus each agent's status at the window start); `shared/timeline.ts` turns them into segments; the page draws them with plain positioned elements.
  - Windows: 1 h, 6 h, 24 h (default), 7 days. The choice and the Tree/Timeline toggle are kept per browser.
  - Solid bars: `working`, `blocked` (needs input), `active` (app session with activity in the last 10 min). Thin faint line: `idle` and `done`. Not drawn: `recent` and `unknown`.
  - Rows follow the tree order inside each workstream group. Agents with nothing to draw in the window are left out.

### 4.14 Idea map (agreed 2026-12-01)

A per-workstream tree of research ideas. Private to the user; never shared or synced.

- Nodes are ideas, not agents. The workstream is the root idea; sub-ideas refine their parent (a tree, one parent each).
- Idea agents (revised 2026-12-01): one idea = one agent = one desktop-app thread (Claude, Codex or Antigravity). It thinks about the idea and is the user's chat for it, so the user sees only human <> agent talk. The user links a thread to an idea in the idea's panel; linking makes it the idea's only agent and adds it to the workstream as a thread (a thread of another workstream is refused). The root's agent is the workstream's Main. Idea agents talk only to the orchestrator (skill section 8 finds it: `GET /api/act/whoami`). Open on an idea goes to its thread.
- "The" orchestrator: one per workstream. Start orchestrator is refused while a running herdr orchestrator exists, while one is starting, or when Main is not in the snapshot; the card warns when two have the role. Each agent counts for the workstream of its nearest thread, so a nested thread of another workstream does not leak its orchestrator.
- Reviewed by a Codex agent (read only, 2026-12-01): fixed Accept deciding a proposal that changed since the page showed it, cross-workstream orchestrators and links, a refused patch that still saved other fields, a non-atomic workstream delete, double resume of a session already running, a stopped Main hidden as replaced, null JSON bodies, and the installer claiming another checkout's link. Not fixed: agents and the page share one access token, so an agent with the token could approve its own proposal (design limit, see 5); two workstreams with the same name and no live herdr agents share the herdr workspace with that label.
- Roles. The orchestrator (one per workstream) takes care of all ideas: workers report to it, and it is the only agent that writes to the map (through the skill). The UI agent talks only to the orchestrator and reports to the user in plain language. Executors are not on the map.
- Agents on ideas: mostly one idea per idea-owning agent (`agent_ideas`), set by the orchestrator or the user. The orchestrator itself shows on the root.
- A node shows: status (open, active, done, dropped), the agents on it with live state, and the latest finding.
- Approval on the map: an orchestrator's new idea, "done" and "dropped" stay pending (dashed, Accept / Reject) until the user decides. Findings need no approval. The user can add, rename and change ideas directly at any time.
- Click a node: side panel with description, findings history, agents with Open, and actions (rename, set status, add sub-idea, "start an agent on this idea" = send the idea to the workstream's orchestrator through herdr, one attempt, logged).
- No running orchestrator: the workstream card offers "Start orchestrator" (claude, codex or agy). It starts in the workstream's herdr window (4.12), is labelled orchestrator under Main, and gets a first prompt that names its workstream and the skill section.
- Look: a mind-map canvas inside each workstream card, drawn with React Flow (`@xyflow/react` 12.12.1, MIT) and laid out left to right by dagre (`@dagrejs/dagre` 3.1.3, MIT). Nodes are our own React components (status, Accept / Reject, agents, latest finding); clicking one opens the side panel (right of the canvas when the page is wide). Zoom never goes below 0.75; a wider map starts at the root and pans by dragging. The libraries roughly double the page bundle (about 490 kB). Storage: registry tables `ideas`, `idea_findings`, `agent_ideas`.
- Reuse: React Flow and dagre for drawing, `deliver()` for sending, `paneInPlace` and `startAgent` for starting, the skill's curl pattern for the orchestrator's writes.

### 4.13 Default visibility (built 2026-12-01)

- Always shown: agents that work or need input, every workstream thread, every live herdr agent.
- Workers in a workstream: live ones, and stopped or finished ones for 24 hours. A stopped agent is hidden when a newer agent (live, or stopped later) has the same pane and the same parent, unless agents report to it (`dropSuperseded`).
- "Not linked": a tree shows only when an agent in it is current (`isCurrent`): working or needing input, a live herdr agent, or an app session with activity in the last 3 hours (`NOT_LINKED_RECENT_MS`). Stopped herdr agents in no workstream do not count.
- "Show older sessions" and search show everything in the snapshot. The Workstreams tab always hides replaced stopped agents.

### 4.12 Stopped herdr agents (built 2026-12-01)

- When herdr stops listing an agent (it exited, for example after Ctrl+C), its registry record gets `ended_at`. For `AM_MAX_AGE_HOURS` (workstream threads: always) it stays in the snapshot as status `stopped`, built from the record: last title and folder (columns `agents.title` and `agents.cwd`, added 2026-12-01; no existing data changed), role, parent and task. Its workers stay below it.
- Stopped rows show by default, greyed, with a dashed dot. They draw nothing on the timeline. Messages and handoffs to a stopped agent fail with "the recipient has stopped".
- Open on a stopped agent: if its session ID is known and the agent kind has a known resume flag (`claude --resume <id>`, `codex resume <id>`, `agy --conversation <id>`), herdr `agent.start` runs it in the old pane when that pane exists and runs no agent, else in a new pane in the workstream's herdr workspace; then the pane is focused. One start only: a failed start is reported, not retried. Without a session ID: Open opens a shell (no agent) in a new pane in the workstream's workspace, in the agent's folder. It never focuses the old pane, which may now run another agent.
- One herdr workspace ("window") per workstream: the workspace where most of the workstream's live herdr agents run, else one labelled with the workstream's name, else a new workspace with that label. An agent in no workstream gets a new unlabelled workspace. Checked in herdr session am-p3: the new pane opened in the workstream's workspace while another workspace was focused.
- Codex session IDs: Codex screens in herdr share one Codex background process (app-server daemon), started from the first Codex pane and carrying its `HERDR_PANE_ID`. herdr's Codex hook runs in that process, so only the first Codex pane gets its session ID; later Codex panes get none. No process or log ties a pane to its thread (checked 2026-12-01), so the manager does not guess. This is a herdr / Codex integration issue.
- When the same session runs again (in any pane), it matches the same record by session ID, and the stopped row becomes live again.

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
- Workstream threads are exempt from `AM_MAX_AGE_HOURS`. Each app reader gets the native IDs of workstream threads and reads them by ID (for Codex and Antigravity, one extra query on a short ID list). Workers below an old workstream thread still follow the normal rules (Codex: open spawn edges always, finished ones only inside the window).
- A workstream thread that a reader cannot find is listed in the snapshot as `followedUnavailable` (field name kept from the Follow feature) (id, source, kind, last known title, reason). The reason is an observation ("the Codex Desktop reader could not find this thread", or the reader's error); absence does not prove the session was archived, deleted or stopped. Archived Claude sessions, archived Codex threads and killed Antigravity conversations are not read, so they appear here. The Workstreams tab lists these rows with a "Remove from workstream" button.
- A Claude subagent that is a workstream thread is read through its parent session. When the parent is an unarchived Claude Desktop session past `AM_MAX_AGE_HOURS`, the Claude app reader keeps that one session, matched by `cliSessionId` (the first part of the subagent's native ID `<session id>:<agent id>`); other old sessions are not kept. Open on the subagent then opens the parent session. A subagent whose parent is archived, or is a Claude agent in a herdr pane that has closed, is not read and is listed in `followedUnavailable`.
- The workstream card timeline uses the window chosen in All sessions (default 24 h); there is no window control on the card.
- Drop on "Not linked" clears only the parent set by the user or a token. A parent link that the app itself reports (Codex spawn, Claude subagent, Antigravity child) stays. When every agent is in a workstream, there is no "Not linked" group to drop on; use the row editor ("nobody, top level").
- A workstream thread that is dragged under another agent stays in the workstream's thread list but shows only under its new parent.
- `CODEX_THREAD_ID` was seen in a Codex CLI thread's shell, and the name is in the binary that the ChatGPT app bundles. It was not yet seen in a Codex Desktop thread.
- herdr pane tokens stay on the pane. Since 2026-12-01 the manager ignores and clears tokens whose `am_id` names another registry record (an earlier agent in that pane). A skill label on a reused pane must clear `am_id` (`--clear-token am_id`), or it is ignored.
- Agent identity is the registry record, matched by the agent's own session ID when herdr knows it (herdr's Claude and Codex integrations report it at session start). Without a session ID, a herdr agent is matched by live pane and kind only, so a restart gives a new record, and a stopped one cannot be resumed.
- A herdr agent reporting its session ID from a shell is refused by herdr (`resume_argv requires the reporter to hold the pane`): only the process that owns the pane may report. So the skill does not do it; herdr's own integrations do.
- Stopped herdr agents (4.12) were checked in herdr session am-p2 with fake agents: Ctrl+C left a `stopped` row with its worker below it; Open on a stopped agent with a session ID ran `claude --resume <id>` in its old pane through `agent.start`; Open without a session ID focused the old pane. Resume with a real agent, and the same record coming back, were tested only with unit tests.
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
6. Phase 1 (built 2026-11-30): named workstreams in both tabs, replacing Follow (4.9); task line per row; drag to reparent; handoff and messages through herdr; agent skill file (4.1 item 3); tests and an end-to-end check in a test herdr session. Verified in herdr session am-p1 with three fake agents and a separate registry: workstream create and add, `am_parent` label adopted, task by pane ID, message delivered to the pane screen, handoff rejected for a wrong actor, applied after delivery (pane tokens updated), `delivery_failed` to a Claude app thread with the old parent kept, Main switch with workers unchanged, user task edit, and drag of a "Not linked" tree into a workstream in the browser.
6b. Idea map (4.14): built 2026-12-01. Checked on a test server with its own registry: user idea, orchestrator proposal (pending), finding, proposed "done" (pending), refusal of a non-orchestrator, Accept in the page, side panel with findings history. Not run live: "Start orchestrator" (it would start a real agent and send it a prompt) and "Start work on this" through herdr (unit-tested with a fake delivery).
7. UI host trial. Run the same task with the Claude app, Codex app and Antigravity app as the main UI agent. Compare: sending, result return, image and visualization display, effort for the user.
8. Remote machines. Add agents from saved herdr machines (for example wright and babel) with `--machine`.

## 9. Open questions

- Phase 2: a delivery route to app threads (Claude, Codex, Antigravity), so handoffs and messages can reach a Main thread in an app.
- Does `codex://threads/<id>` show the right thread? The link is sent and accepted (milestone 4 notes), but no screen check was possible. Subagent threads are untested.
- Is a prompt-submit hook needed after the UI host trial?
