# Agent Manager: Design Plan

> **This is a historical record.** It describes the early design, up to about 3 December 2026, when an orchestrator agent in a herdr pane routed the work. The app has changed since then: the server starts workers, herdr is optional, and the page has other names and screens. For the current app, read [README.md](README.md) and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## 1. Goal

A local web app on this Mac for the user's coding agents.

- The user works by **workstream**: a named line of work. Each workstream is the root of an **idea map**, a tree of research ideas.
- The user talks to one **app thread per idea** (Claude, Codex or Antigravity desktop app). The root's thread is the workstream's **Main**.
- One **orchestrator** per workstream (an agent in a herdr pane) handles all communication between agents. It starts and directs workers, records their results on the map, and proposes new ideas for the user to approve.
- The user sees only human <> agent talk. Agent-to-agent traffic stays behind the scenes, through herdr.
- The page also shows every agent the manager can find, its status and recent activity, and opens any agent in its own tool.

## 2. Principle: reuse first

Write as little code as possible. Use what herdr, Claude, Codex and Antigravity already provide.

- Agents start, prompt, read and wait for other agents with the `herdr` CLI. The manager adds no CLI and no MCP server for this.
- Within one product, agents use that product's own subagents (Claude Task subagents, Codex spawned threads). herdr crosses products, for example a Claude orchestrator directing a Codex worker.
- Each desktop app opens its own threads through its own link scheme (4.9).
- React Flow draws the map as a compact left-to-right tree.
- The manager's own code is limited to what no tool provides: the registry, the idea map, places, the overview page and the timeline.

Trade-off: prompts that agents send to each other with `herdr agent prompt` are not logged by the manager. herdr keeps no message history. Only messages sent through the manager (the page, `POST /api/act/send`, "Start work on this") are logged.

## 3. What herdr provides

Verified against herdr 0.9.5 (API protocol 22). Socket: `~/.config/herdr/herdr.sock`, newline-delimited JSON (`{"id","method","params"}`). Schema: `herdr api schema --json`.

| Need | herdr API / CLI |
|---|---|
| List agents | `agent.list`: pane ID, agent kind, status, cwd, workspace and tab IDs, title, session ID |
| Live updates | `events.subscribe` (per-pane `pane.agent_status_changed` needs a `pane_id`) |
| Send a message | `agent.prompt` (refuses with `agent_blocked` at an approval dialog) |
| Read output | `agent.read` (socket source name `recent_unwrapped`; the CLI flag is `recent-unwrapped`) |
| Wait for state | `agent.wait` / `herdr agent wait` |
| Start an agent | `pane.split` or `workspace.create`, then `agent.start --kind <kind>` (optional agent arguments, for example a resume flag) |
| Focus | `agent.focus`, `pane.focus` |
| Remote servers | `--machine <label>` |
| Agent instructions | `herdr --skill` prints herdr's own agent skill (it applies only inside a herdr pane) |

Agent status values: `idle`, `working`, `blocked`, `done`, `unknown`. herdr provides no parent links between agents, no roles and no message log. The manager no longer uses herdr's pane metadata labels (`report-metadata` tokens) at all (4.6).

## 4. Design

### 4.1 Components

1. Backend: one Node process.
   - One subscription connection to the herdr socket; rescans app data every 5 s.
   - Registry (SQLite, `~/.config/agent-manager/registry.db`): stable agent IDs, workstreams, the idea map, places, tasks, message log, status history.
   - Serves the web page, a small HTTP API and SSE updates on `127.0.0.1:7777`.
2. Web page.
   - **Workstreams** tab: one card per workstream with its idea map (4.5).
   - **All sessions** tab: every agent, a flat list per workstream labelled by place, then "Not linked" (4.7); a timeline toggle.
3. Agent skill: `plugin/skills/project-atlas/SKILL.md`, installed for Claude Code, Codex and Antigravity (4.11).

### 4.2 Registry data model

```
agents            one row per agent the manager has seen
  id              manager ID (stable UUID)
  source          herdr | claude-app | codex-app | agy-app | claude-subagent
  external_id     native ID for app sources and subagents; null for herdr
  agent_session   herdr agent session ID (Claude: the Claude Code session ID)
  pane_id         current herdr pane ID (herdr only)
  kind            claude | codex | agy | ...
  title, cwd      last title and folder seen (herdr; for stopped rows)
  role_note       the user's note on the agent
  role, parent_id kept but no longer read or written (4.6)
  created_at, last_seen_at, ended_at

workstreams       id, name, main_agent_id, orchestrator_id, created_at
workstream_threads  agent_id, workstream_id, added_at, title   (Main and idea threads)
ideas             id, workstream_id, parent_id (null = under the root), name, description,
                  status (open|active|done|dropped), pending (new|done|dropped),
                  proposed_by, proposed_at, rationale, plan, pending_reason, created_at, updated_at
idea_findings     idea_id (an idea or a workstream ID for the root), text, by, at
agent_ideas       agent_id, idea_id, by ("user" or an agent ID), at, label
agent_tasks       agent_id, task, at, by
messages          from_agent_id (null = the user), to_agent_id, text, sent_at, via, outcome (submitted|queued|error), error, read_at
status_events     agent_id, status, at   (kept 30 days)
parent_changes    history of old parent changes (kept, no longer written)
follows           old Follow feature (no longer created or read; rows left untouched)
```

### 4.3 Sources and the Open action

The manager reads agents from each tool's own data. All app formats are private and can change with an app update. Each reader is one file in `server/sources/`.

- herdr: `agent.list` and events.
- Claude app: one JSON record per session in `~/Library/Application Support/Claude/claude-code-sessions/<account>/<org>/local_<id>.json`.
- Codex (ChatGPT app): `threads` table in `~/.codex/state_5.sqlite`.
- Antigravity app: `conversation_summaries` in `~/.gemini/antigravity/conversation_summaries.db` (opened with `immutable=1`; `project_id` read only when the column exists).
- Claude subagents: `~/.claude/projects/<cwd-slug>/<session-id>/subagents/`.

Open:

- herdr agents: `agent.focus`, then the terminal app that runs a herdr window is raised.
- Claude app: `claude://code/continue?session=local_<id>`.
- Codex: `codex://threads/<thread id>`.
- Antigravity opens the project, selects its native sidebar link matching `/c/<conversation_id>` through macOS Accessibility, and checks the displayed URL. If selection is unavailable, the page names the chat to select manually.
- Claude subagents open their parent session.
- Stopped herdr agents: see 4.8.

### 4.4 Workstreams

- A workstream is a named line of work, named by the user. It is the root idea of its map.
- Its threads are its **Main** (the root's thread) and one **idea thread** per linked idea. A thread is in at most one workstream.
- A thread joins only through the map: linked to an idea in the idea's panel, or made Main in the root's panel. Nothing joins by folder or by itself. Unlinking or replacing an idea's thread also takes it out of the workstream (Main stays).
- Workstream threads are read past `AM_MAX_AGE_HOURS`. A thread a reader cannot find is listed as `followedUnavailable` (field name kept from the Follow feature) with an observed reason and a "Remove from workstream" button.
- Each agent's task line: agents post it through the skill (`POST /api/act/task`); the user can edit it.

### 4.5 Idea map

A per-workstream tree of research ideas. Private to the user; never shared or synced.

- Nodes are ideas. The workstream is the root; sub-ideas refine their parent (one parent each).
- One idea = one app thread (its "idea agent"). It thinks about the idea and is the user's chat for it. The root's agent is Main. Open in a node’s side panel goes to its thread.
- The orchestrator is the only agent that writes to the map (skill section 7): it proposes ideas, posts findings, sets status and assigns workers. A proposal carries `why` (1 to 3 sentences) and a detailed `plan` (markdown, up to 20,000 characters); the skill requires both, the page flags a proposal without a reason. `explain` adds them to an earlier proposal.
- Approval on the map: an orchestrator's new idea, "done" and "dropped" stay pending (dashed, Accept / Reject) until the user decides. Accept refuses a proposal that changed since the page showed it. Findings need no approval.
- The user adds ideas ("+ Add idea", "Add a sub-idea"), renames, changes status and deletes them directly. Deleting an idea, deleting a workstream and rejecting a proposed new idea ask for confirmation first.
- A circle shows the idea name, with edge badges for pending approval, linked thread status and queued messages. Clicking it opens the side panel: "Why it was suggested" (proposer, time, reason, plan, Accept / Reject), name, status, description, add sub-idea, "Start work on this" (sends the idea to the orchestrator through herdr, one attempt, logged), the idea's thread (Open, "Set idea agent…", Unlink), and findings history. The root's panel also has "Change Main…" and the orchestrator section (4.6).
- Free-form layer (2026-12-26): one JSON canvas per workstream in the registry table `idea_canvas` holds card positions, loose notes and drawn connections. It never writes to `ideas` or `idea_links`. An untouched map keeps the automatic tree. The first edit fixes every shown idea in place; a later idea goes beside its parent in a free spot. Saves carry a revision, and the page reapplies its edit when another window saved first. The hub map stays automatic.
- React Flow draws straight edges from the center of each parent to its children. The workstream sits at the origin. Each branch gets angular space proportional to its leaf count, and crowded rings expand to keep circles apart. The map re-fits when the panel opens or closes.
- The workstream card shows no thread list: the map shows every thread you talk to. One line counts the agents behind the scenes (orchestrator, workers).

### 4.6 Places instead of roles and "reports to"

Built 2026-12-03. There are no roles and no agent-to-agent tree. Each agent has a **place**, computed in `shared/places.ts`:

| Place | Comes from |
|---|---|
| Main | the workstream's Main thread |
| Idea thread | an app thread linked to an idea by the user |
| Orchestrator | the workstream's one orchestrator, stored on the workstream |
| Worker for <idea> | an agent the orchestrator assigned to an idea (or to the whole workstream), with an optional label it chooses (for example "reviewer") |
| Subagent of <thread> | a native subagent (Claude Task subagent, Codex spawn, Antigravity child), placed with the nearest placed agent above it |
| Not linked | none of the above |

- A workstream's members: Main, its idea threads, its orchestrator, the workers assigned to its ideas or root, and their native subagents.
- The orchestrator: stored on the workstream. "Start orchestrator" (claude, codex or agy) starts one in the workstream's herdr window, stores it, and gives it a first prompt that names its job. The root's panel has "Set orchestrator…" (running herdr agents that are not threads). An agent orchestrates at most one workstream; Main or an idea's thread cannot be the orchestrator. A running orchestrator blocks a second start.
- Workers: the orchestrator assigns each worker it starts (skill section 3 / `op:"assign"`). It cannot assign Main, an idea's thread, an orchestrator, or another workstream's worker.
- The manager no longer reads or writes herdr pane labels.
- Reset, approved by the user on 2026-12-03 (backup `~/.config/agent-manager/registry.db.backup-2026-12-03`): 84 stored roles and parent links cleared; the manager's labels cleared on 5 herdr panes; orchestrators stored once (Transport with Lineage Topics → Claude Code `w6:p1`, Agent Manager → Codex `w8:p1`, Neurips Poster → none). Workers that only the old labels placed became "Not linked" until their orchestrator assigns them.
- Compatibility: the server keeps the old role rule only for a workstream with no stored orchestrator (after the reset it matches no agent), and the old API fields (`PATCH /api/agents/:id` `role` and `parentId`, `POST /api/act/handoff`) still work, so the existing tests pass. The page does not use them. Removing them and their tests needs the user's OK.

### 4.7 All sessions and default visibility

- A flat list per workstream, each agent labelled by its place, ordered Main, orchestrator, linked idea threads, then other agents, newest last-seen time first within each group. Then "Not linked". No tree and no drag; the row editor has Task and Note only. Open, live output and the send box (herdr agents) stay. The toggle is List / Timeline.
- Default view: every workstream member; in "Not linked" only current agents (`isCurrent`: working or needing input, a live herdr agent, or an app session active in the last 3 hours). A stopped agent that a newer agent replaced (same pane, same parent) is hidden, unless it is a workstream thread. "Show older sessions" and search show everything.
- Health chips show whether each source can be read.

### 4.8 Stopped herdr agents

- When herdr stops listing an agent, its record gets `ended_at`. For `AM_MAX_AGE_HOURS` (workstream threads: always) it stays as a `stopped` row from its record (last title and folder).
- Open on a stopped agent: with a known session ID and resume flag (`claude --resume <id>`, `codex resume <id>`, `agy --conversation <id>`), `agent.start` resumes it in the old pane if that pane is free, else in a new pane in the workstream's herdr workspace. A session that already runs elsewhere is focused, never started twice. Without a session ID, Open opens a shell in a new pane in the workstream's workspace, in the agent's folder.
- One herdr workspace per workstream: where most of its live herdr agents run, else one labelled with its name, else a new labelled one.
- Identity: an agent is its registry record, matched by its own session ID when herdr knows it, else by live pane and kind.

### 4.9 Communication

- Idea threads and Main (desktop apps) talk only to their workstream's orchestrator, with the herdr CLI (skill sections 6 and 8: `herdr agent prompt … --wait`, `herdr agent read`, `herdr agent wait`). The app can wait and read in the same turn. Incoming messages to Claude Code and Codex also trigger a native notice (4.9).
- The orchestrator resolves the current idea link before dispatch, delegates execution to the linked agent or an assigned worker, manages dependencies and handoffs, and relays the findings to Main. If another recipient already has the task, flag the mismatch before prompting either agent, check pickup, and agree on one owner.
- Routing example (2026-12-03): the paper-ideas card linked to Antigravity’s “Attractive Writing Paper Ideas” while message #54 was queued for the unlinked Claude chat “Search for attractive ideas for writing paper.” The orchestrator prompted Claude before flagging the mismatch. Soheun subsequently assigned the literature follow-up to the linked Antigravity chat.
- "Start work on this" in an idea's panel sends the idea to the orchestrator (one herdr delivery, logged).
- `POST /api/act/send` delivers a message to a herdr agent (one attempt, logged). Before typing, the manager checks that herdr still lists the same agent kind in that pane; otherwise nothing is typed (an agent that crashed to a bare shell must never receive text as shell commands). The page's own send box does the same check. A message to a desktop-app thread (Claude, Codex, Antigravity) is queued instead (outcome `queued`, HTTP 202); a stopped thread gets an error.
- Reaching the user's threads (field report from the orchestrator `w6:p1`, 2026-12-03): `op:"list"` gives each agent a `reach`: herdr; a Claude desktop thread via Claude Code's own cross-session messaging, addressed by the session name (the manager cannot do this itself; a Claude Code orchestrator can); or none. Superseded the same day by the queue below: app threads are now `{via:"queue", to, pickup}` (`next-prompt` for Claude and Codex, `inbox-check` for Antigravity), and a Claude thread also gives `claudeSession` for an immediate wake by a Claude Code orchestrator; `none` is left for stopped agents.
- Queue for app threads (user request 2026-12-03, "queue + hooks"): queued messages stay in `messages` until picked up. `GET /api/act/inbox?agent=REF|session=ID[&peek=1]` returns them with a ready text block and marks them read. A `UserPromptSubmit` hook (`scripts/inbox-hook.ts`, installed by `npm run skill:install` into `~/.claude/settings.json` and `~/.codex/hooks.json`) calls it with the hook's `session_id` (the Claude Code session ID or the Codex thread ID) and adds the messages to the prompt as `additionalContext`. It never blocks a prompt (2 s timeout, exit 0). Antigravity has no verified hook output yet, so its thread calls the inbox from the skill (section 8). The page shows "N waiting" on the thread's card and row. Codex and Claude now receive a separate native notice after the message is stored.
- Claude delivery check (2026-12-03): the send reports `claudeNotice: "delivered"` only when the notice shows up in the receiver's transcript (`~/.claude/projects/*/<session id>.jsonl`; about 0.3 s in the live test on an idle session), else `"unconfirmed"`; the message then waits for the prompt hook. `"written"` is left for a context without the check.
- Health check and notices (user request 2026-12-03, after the first live loop: Antigravity's sandbox denies all outbound connections, so worker reports never arrived). Push: each refresh, `server/health.ts` compares every placed worker's herdr state with the last one. When a worker settles (4 s) after working, gets blocked or stops (or its pane closes), the server types a `[Agent Manager] worker status:` notice into the orchestrator's pane and logs it as a message from the manager. The notice is the orchestrator's main signal that a turn ended. It includes the last 40 lines of the worker's pane. Turn ends are batched per workstream for 30 s; blocked and stopped workers go at once and flush the batch. Pull: `op:"health"` returns the workstream's workers, threads and problems (blocked, stopped or idle workers, messages unread for 15 min, send errors in the last 2 h) and a `resume` command (for example `claude --resume <id>`) for each stopped worker with a verified session ID.
- Orchestrators dispatch and get woken (user decision 2026-12-03): they send briefs without `--wait` and end their turn. Workers no longer self-report (skill section 5 removed); each brief ends with "finish with a short summary of what you changed and what is not done". Failure handling: a worker blocked at an approval gives the orchestrator a notice not to answer it, and the server alerts the user directly (a queued, woken message to the workstream's Main thread plus a page banner with "Go to pane"); only the user answers approvals. A stopped worker is revived once by the orchestrator (the `resume` command from `op:"health"`, else start fresh and resend the brief); a second stop goes to the Main thread. An orchestrator blocked at an approval alerts the user the same way. A stopped orchestrator is resumed once by the server in its pane (no focus change); if that fails or it stops again, the server alerts the user via Main. The orchestrator does not handle its own crash.
- The orchestrator can take a worker off the map (`op:"unassign"`), and `op:"list"` hides stopped rows that a newer agent replaced.

#### Message routes within a workstream

To reach another idea chat, the sender prompts its workstream’s orchestrator in herdr. The orchestrator then sends to the destination chat through Agent Manager.

```mermaid
flowchart LR
    C["Codex desktop idea chat"]
    L["Claude Code desktop idea chat"]
    A["Antigravity desktop idea chat"]
    O["Orchestrator in herdr"]
    W["Worker in herdr"]

    C -->|"Prompt the pane"| O
    L -->|"Prompt the pane"| O
    A -->|"Prompt the pane"| O

    O -->|"Manager inbox + codex queue notice"| C
    O -->|"Manager inbox + Claude socket notice"| L
    O -->|"Manager inbox for later pickup"| A

    O <-->|"herdr pane prompts"| W
```

The native notice can wake a loaded Codex chat or a live Claude Code session whose inbound settings accept it. Both routes work without a dedicated relay thread. Antigravity reads its inbox when it checks in. Waking an independent Antigravity desktop chat remains unverified.

### 4.10 Status history and timeline

- `status_events` gets a row when an agent's status changes. Rows older than 30 days are deleted.
- The timeline (All sessions, List / Timeline toggle; also per workstream card) groups agents like the list and draws each agent's busy periods over 1 h, 6 h, 24 h (default) or 7 days. Solid bars: `working`, `blocked`, `active`. Thin line: `idle`, `done`. Not drawn: `recent`, `unknown`, `stopped`.

### 4.11 Agent skill

- `plugin/skills/project-atlas/SKILL.md` with ready curl commands to `http://localhost:7777`. `plugin/` is also an Antigravity plugin. `npm run skill:install` links the skill into `~/.claude/skills` and `~/.agents/skills` and installs the plugin with `agy plugin install` (a copy: run it again after editing). It replaces or removes only its own links.
- Self-ID: Codex agents (herdr or app) `codex-thread:$CODEX_THREAD_ID`; other herdr agents `$HERDR_PANE_ID`; Claude app threads `claude-app:$CLAUDE_CODE_HOST_SESSION_ID`; Antigravity app threads `agy-app:$ANTIGRAVITY_CONVERSATION_ID` (verified 2026-12-01). Fixed 2026-12-03: Codex CLI agents in herdr run their shells in one shared Codex daemon, which keeps the env of the pane that started it, so `$HERDR_PANE_ID` named another pane (w8:p1 sent as w6:p2; herdr's own Codex hook has the same fault, so its Codex `agent_session` is unreliable). The server resolves `codex-thread:<id>` to a Codex desktop thread, else to the one running herdr Codex pane whose title is the thread's name from `~/.codex/session_index.jsonl` (`server/codexThreads.ts`); none or several is an error, never a guess.
- Sections: 1 variables; 1b agents of your workstream; 2 task line; 3 place a worker you started (orchestrator); 4 send a message; 6 direct an orchestrator from a desktop app; 7 orchestrator: keep the idea map (`list`, `propose`, `explain`, `finding`, `status`, `assign`); 8 idea agent: your idea and orchestrator (`GET /api/act/whoami`).
- Sandboxes: use `localhost`, not `127.0.0.1` (Antigravity's proxy refuses bare IPs). If a sandbox blocks a call ("Port 7777 not allowed for HTTP"), rerun only that command outside the sandbox with the user's approval; in that approved run only, add `--noproxy localhost` (the user's decision, 2026-12-01). No other workaround. Update 2026-12-05: Antigravity's terminal sandbox is off (`enableTerminalSandbox: false`); its proxy still refuses `localhost:7777` (403), and `curl --noproxy localhost` reaches it (200). The user allowed Antigravity agents to add `--noproxy localhost` to Agent Manager calls by default, for `localhost` only.

### 4.12 Reconciliation

- App sessions: rescan every 5 s.
- herdr agents: match by agent session ID, then by live pane ID with the same kind. Unseen herdr rows get `ended_at` only when herdr was read successfully.

## 5. Security

The page can type into agent terminals. Anyone who can reach it can run code as the user.

- Bind to `127.0.0.1` only and reject other `Host` headers (`127.0.0.1:7777` and `localhost:7777` are accepted).
- Token on every API request (`~/.config/agent-manager/token`); changes accept it only in the `Authorization` header. The page keeps it per browser tab.
- Never answer approval dialogs from the page. Blocked agents are refused with a clear reason.
- Design limit: agents use the same token as the page, so an agent that reads it could approve its own proposals.

## 6. Known limitations

- Agent-to-agent prompts are not logged (section 2).
- `idle` and `done` do not guarantee that the agent is at its prompt. "Live" for Claude and Codex app sessions is a guess from the last activity time.
- App data formats are private; an app update can break a reader.
- A loaded Codex client can consume a native queue notice. Claude Code needs a live matching session socket and inbound settings that allow the notice. Antigravity requires inbox pickup.
- The timeline shows only agents in the current snapshot, and status is recorded only while the manager runs.
- Codex session IDs: Codex screens in herdr share one Codex background process, started from the first Codex pane and carrying its `HERDR_PANE_ID`. herdr's Codex hook runs there, so only the first Codex pane gets its session ID; later Codex agents in herdr cannot be resumed and get a new record when restarted. No process or log ties a pane to its thread, so the manager does not guess. This is a herdr / Codex integration issue. A herdr agent cannot report its own session ID from a shell (`resume_argv requires the reporter to hold the pane`).
- Two workstreams with the same name and no live herdr agents share the herdr workspace with that label.
- herdr's own screen detection decides the status of known kinds; a fake test agent cannot report `working`.
- Usage tracking: `server/usage.ts` builds `Snapshot.usage`. Codex: last `rate_limits` event of the newest rollout file (epoch seconds, converted to ms). Claude: `claude -p "/usage" --output-format json --no-session-persistence --strict-mcp-config --setting-sources ""` in the background at most every 5 minutes (30 s timeout); the `result` text gives "Current session" (5 hours) and "Current week (all models)" with reset phrases such as "Dec 8 at 10pm (America/New_York)". Fallback: the status line script writes `~/.config/agent-manager/usage/claude.json` (only Claude Code terminal sessions run it, so it can lag). Antigravity: `agy -p "/usage" --output-format json`, run in the background (cwd temp dir, 15 s timeout) at most every 5 minutes; headroom counts the Gemini group only. Sign-in problems: usage readers and the tails of blocked, stopped and finished workers are matched against a narrow auth pattern (`authErrorIn`, prompt lines skipped); `authError` goes on the usage entry, the orchestrator notice gets a "cannot sign in" line, and the user is alerted once per provider and episode via Main. A reading older than 2 hours (`USAGE_STALE_MS`) is stale and its headroom is null. Headroom is 100 minus the highest used percent of a window that has not reset yet. Readers fail open with a note; `op:"health"` passes the list through.

## 7. Stack

TypeScript on Node 24+ (native type stripping, built-in `node:sqlite`), React and Vite for the page, React Flow for the map, Vitest for tests. No CLI package.

## 8. Milestones

1. Done. Read-only overview of herdr agents and Claude, Codex and Antigravity app sessions.
2. Done. Registry, stable IDs, native parent links (later replaced by places, 4.6).
3. Done. Agent panel: live output, send box, message log.
4. Done (2026-11-28). Status history, Open button. Verified: status history live with a real Claude agent in an isolated herdr session and in the real registry for app sessions; Open sends the Claude and Codex links (the Codex thread switch itself was not seen).
5. Done. Timeline view, verified in headless Chrome against the live registry.
6. Done. Phase 1 (2026-11-30): named workstreams, task lines, skill, herdr messaging; idea map (2026-12-01, 4.5); places instead of roles with the reset (2026-12-03, 4.6). Checks: isolated herdr sessions with fake agents (messages, stopped rows, resume, workstream window), test servers with their own registries (idea map flows), a read-only review by a Codex agent (14 of 16 findings fixed), and the flat All sessions view on a copy of the real registry.
7. UI host trial: the same task with the Claude, Codex and Antigravity app as the idea threads. Compare sending, result return, image and visualization display, and effort for the user.
8. Remote machines: agents from saved herdr machines (for example wright and babel) with `--machine`.

## 9. Open questions

- Not run live yet: "Start orchestrator" (it starts a real agent). Done live on 2026-12-03: the orchestrator `w6:p1` re-read the skill, listed its workstream and assigned its three workers to the CloneCast idea with labels (reviewer, scorer, data builder + probe) through `op:"assign"`.
- Waking an app thread when a message arrives (user request 2026-12-03). The queue (4.9) delivers only at the next prompt. Codex now gets a separate notice via `codex queue`; the original payload stays in the manager inbox for one-time pickup. For Claude Code the manager writes a notice to its live inbox socket. Waking an independent Antigravity desktop conversation remains open.
- Antigravity `PreInvocation` hook output format (to add context like the Claude and Codex hooks): unverified.
- Does `codex://threads/<id>` show the right thread?
- Is a prompt-submit hook needed after the UI host trial?

## 10. History of earlier designs

- 2026-11-28: project cards by folder, roles (user-interface, orchestrator, executor, reviewer, unassigned) and a "reports to" tree set in the page or through herdr pane labels (`am_role`, `am_parent`, `am_id`).
- 2026-11-29: groups by user-interface agent instead of folder; Follow tab for main threads.
- 2026-11-30: named workstreams replaced Follow (the `follows` table stays, unread); drag to reparent; handoff through herdr.
- 2026-12-01: idea map; one app thread per idea; "the" orchestrator; stopped agents; installable skill; default visibility.
- 2026-12-03: places replaced roles and "reports to"; the user approved a reset of the old roles, parent links and pane labels (backup kept). Full details of each step are in git history (`git log -p PLAN.md`).
