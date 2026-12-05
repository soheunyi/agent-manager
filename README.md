# Agent Manager

A local web page that shows the coding agents running on this Mac, grouped by workstream:

- Agents in herdr panes (live status from the herdr socket API).
- Claude desktop app sessions (Code tab).
- ChatGPT desktop app Codex threads.
- Antigravity desktop app conversations.

## Getting started

Requirements:

- macOS.
- Node 24 or later (`node --version`).
- herdr installed, with its server running. Workers and orchestrators run in herdr panes.
- `curl` and `jq` on your PATH. The agent skill uses them.
- One or more agent apps: Claude Code or the Claude desktop app, Codex (CLI or ChatGPT desktop app), Antigravity (app or `agy` CLI).

Steps:

1. Install the dependencies and build the page:

   ```bash
   npm install
   npm run build
   ```

2. Start the server. Keep this terminal open.

   ```bash
   npm start
   ```

3. Open the URL that `npm start` prints. It contains the access token, so open this link and not a bare `http://localhost:7777`. The page shows "live" next to the title when it is connected.

4. In a second terminal, install the agent skill and the prompt hooks for every agent app that is on this Mac:

   ```bash
   npm run skill:install
   ```

5. Check the install. Each app that you use must show `installed`:

   ```bash
   npm run skill:status
   ```

6. Restart your agent apps, or open new chats, so that they load the skill.

What to expect in each app:

- Claude Code and Codex get a link to the skill in this repo, so a skill edit reaches them at once.
- Codex can ask you one time to trust the new prompt hook. Accept it, or queued messages do not reach Codex threads.
- Antigravity gets a copy of `plugin/`. Run `npm run skill:install` again after each skill edit. Its proxy refuses `localhost:7777`, so the skill tells Antigravity agents to add `--noproxy localhost` to their Agent Manager calls.

Try it:

1. In an agent app, open a new chat and ask: "Report your current task to the Agent Manager." The task line shows on that chat's row in **All sessions**.
2. On the **Workstreams** tab, click **New workstream**, give it a name, and attach that chat as Main.
3. On the workstream's idea map, click **Start orchestrator**. Then ask your Main chat for work that needs workers; the orchestrator starts them in the workstream's herdr window.

If a chat says that it cannot reach the Agent Manager, make sure that `npm start` still runs. To remove everything that the installer added, run `npm run skill:uninstall`. The sections below give the details.

A **workstream** is a named line of work (for example "theory"). You name it and add its top-level threads: for example a Claude Desktop thread and a Codex Desktop thread. One thread is **Main** (marked ★); it is only where the workstream's Open button goes. Switching Main moves nothing. A thread is in at most one workstream, and it joins only when you add it. Workers belong to a workstream through the "reports to" tree, so a spawned subagent joins with its parent.

The page opens on **Workstreams**: one card per workstream with Main's activity, a summary of the workers (working, needs input, seen in the last 10 minutes) and Open. Expand a card to see each thread with its workers, add or remove threads, make another thread Main, rename the workstream or show its timeline. User-interface threads in no workstream are suggested below the cards, with "Add to workstream…". Workstream threads are read even when they are older than `AM_MAX_AGE_HOURS`.

To start with an empty workstream, click **New workstream** at the top of the Workstreams tab, enter a name, and click **Create**. Open a chat in your agent app, then select it from **Attach Main chat…** on the new workstream card. The picker updates as Agent Manager discovers sessions.

**All sessions** shows every agent grouped the same way: one group per workstream, then "Not linked" for agents in no workstream. By default it shows what you can act on: every workstream thread with its workers (stopped ones for 24 hours), and in "Not linked" only trees with an agent that works, needs input, runs in herdr, or is an app session active in the last 3 hours. A stopped agent that a newer agent replaced (same pane, same parent) is hidden. "Show older sessions" and the search box show everything. Folders never group agents; each row shows its folder as a small label (a child row only when its folder differs from its parent's). The search box covers every session, older ones included.

Claude Desktop and Codex Desktop report no run state, so for them the page shows "last seen" with the time of the last activity, never "working". herdr and Antigravity report a real state.

Each group shows a "reports to" tree. Parent links come from the apps (Codex subagent threads, Claude subagents, Antigravity child conversations) and from you:

- Drag a row onto another row to make that row its parent. This works across workstreams; the worker and its own workers move with it. Drop a top-level thread on a workstream name to add it to that workstream. Drop a row on "Not linked" to clear the parent you set.
- Click a row to set its role (user-interface, orchestrator, executor, reviewer), its task and who it reports to.

Roles and parents set by you are kept in `~/.config/agent-manager/registry.db`. For herdr agents they are also shown in the herdr TUI as pane tokens (`am_role`, `am_parent`, `am_id`); panes you have not touched get no tokens.

Each row shows the agent's latest **task** line. Agents post it themselves through the skill below; you can also edit it.

Agents can also set these links themselves. An agent that starts a worker in herdr labels it with herdr's own command, and the manager adopts the labels:

```bash
herdr pane report-metadata <worker pane> --source agent-manager --token am_role=executor --token am_parent=$HERDR_PANE_ID
```

`am_parent` can be a herdr pane ID, a manager ID, or a snapshot key such as `claude-app:local_<id>` (a Claude app session finds its own ID in `CLAUDE_CODE_HOST_SESSION_ID`). A change you make in the web page wins over an older label.

Each row has an Open button. herdr agents are focused in herdr (and the terminal that shows herdr comes to the front). Claude app sessions and Codex threads open in their app with the app's own link. Antigravity Open selects the sidebar link matching the conversation ID and verifies the displayed chat. This uses Swift and macOS Accessibility permission for the terminal running Agent Manager. If the link is hidden or selection is unavailable, Open brings up the project and names the chat. Claude subagents open their parent session.

Status changes are recorded in the registry (`status_events`, kept 30 days). The Timeline toggle at the top shows them per workstream over the last 1 h, 6 h, 24 h or 7 days: solid bars for working, needs input and app activity, a faint line for idle or done. Recording happens only while the manager runs, and agents that are no longer in the snapshot (closed herdr panes, old app sessions) are not shown.

A herdr agent that stops (for example after Ctrl+C) stays in the tree as a grey **stopped** row for `AM_MAX_AGE_HOURS` (a workstream thread: always), with its workers still below it. Open on a stopped row resumes its session in herdr (`claude --resume`, `codex resume`, `agy --conversation`) in its old pane, or in a new pane in the workstream's herdr workspace if that pane is gone or busy. If herdr has no session ID for it, Open opens a shell in a new pane in the workstream's workspace, in the agent's folder. Each workstream uses one herdr workspace: the one where most of its live agents run. Agents are remembered by their own session ID, not by their pane: labels that an earlier agent left on a reused pane are ignored and cleared.

Click a herdr agent to see its live output (refreshed every 2 s) and send it a prompt (Enter sends, Shift+Enter adds a line). Prompts are refused while the agent waits at an approval or question; answer those in its terminal. Every prompt is logged in the registry with its outcome. Agents in desktop apps cannot be read or prompted from here.

## Idea map

The **Ideas** map places the workstream in the center, with ideas branching outward in circles. Drag to pan, click a circle to open its side panel, and click the canvas to close it. Nothing here is shared or synced; it stays in your local registry.

- The workstream's **orchestrator** keeps the map through the skill (orchestrator.md, "Keep the idea map"): it proposes ideas, posts findings, sets status and puts agents on ideas. It is the only agent that can write to the map. Executors are not shown.
- Click a proposal to see **why it was suggested**: who proposed it and when, the reason, and the detailed plan the orchestrator saved with it, with Accept / Reject right there. A proposal without a reason is flagged.
- An orchestrator's new idea, "done" and "dropped" wait for you: their circles show a dashed outline and a question mark. The header counts pending proposals. Findings show at once.
- Each idea has one **idea agent**: a Claude, Codex or Antigravity thread you link in the idea's panel. You talk to it about that idea; it talks only to the orchestrator behind the scenes (skill section 5). The root's agent is the workstream's Main. A dot on the circle shows the linked thread’s status. **Open** in the side panel takes you to that thread. Change Main in the root idea's panel. In All sessions, Main and idea threads show "★ Main" / "idea: …" (their role and place are set by the map, so the editor locks them), and workers show "for: …" with the idea the orchestrator put them on. Unlinking an idea's thread also takes it out of the workstream. The orchestrator and workers stay behind the scenes (one line counts them; All sessions shows them).
- You can add, rename, change and delete ideas yourself at any time. Click an idea for its panel: description, findings history, agents on it with Open, "Add a sub-idea" and **Start work on this**, which sends the idea to the orchestrator through herdr.
- A workstream with no orchestrator shows **Start orchestrator** (claude, codex or agy-cli). It starts in the workstream's herdr window, labelled as orchestrator under Main, with a first prompt that names its job.

## Places, not roles

There are no roles and no "reports to" tree. Each agent has a **place**: ★ Main, an idea's thread, the workstream's **orchestrator** (stored on the workstream; set by Start orchestrator or "Set orchestrator…" in the root idea's panel), a **worker for an idea** (the orchestrator assigns it, with an optional label such as "reviewer"), a subagent of a thread, or not linked. All sessions is a flat list per workstream, labelled by place; the only tree is the idea tree. The orchestrator handles all communication between agents.

## Agent skill

[plugin/skills/agent-manager/SKILL.md](plugin/skills/agent-manager/SKILL.md) tells agents how to use the manager with `curl`: report their task, label a herdr worker they started, send a message to a herdr agent, and hand off a worker to another agent. It also tells a UI agent in a desktop app how to direct an orchestrator in herdr (`herdr agent prompt … --wait`, `read`, `wait`); herdr's own skill does not apply outside a herdr pane.

**Worker notices and alerts.** Workers do not report; each brief ends by asking for a short summary of what changed and what is not done. The server types a `[Agent Manager] worker status:` notice into the orchestrator's pane when a worker's turn ends. The notice includes the last 40 lines of the worker's pane. Turn ends are batched per workstream for 30 s; blocked and stopped workers go at once. When a worker is blocked at an approval, the orchestrator must not answer it. The server alerts you instead: a queued, woken message to the workstream's Main thread and a page banner with "Go to pane". The orchestrator revives a stopped worker once (`op:"health"` gives a resume command when a verified session ID exists). If the orchestrator is blocked, the server alerts you. If it stops, the server resumes it once in its pane; if that fails or it stops again, you get an alert via Main.

Install it for every agent app found on this Mac:

```bash
npm run skill:install
```

- Claude Code (`~/.claude/skills`) and Codex (`~/.agents/skills`): a symlink to the skill in this repo, so edits reach them at once.
- Antigravity: `agy plugin install plugin/` (the `plugin/` folder is an Antigravity plugin). This copies the plugin, so run `npm run skill:install` again after editing the skill.
- Claude Code and Codex hooks: a `UserPromptSubmit` entry in `~/.claude/settings.json` and `~/.codex/hooks.json` that runs `scripts/inbox-hook.ts`. When you send a prompt in a desktop-app thread, it adds the messages that agents queued for that thread. Only this one entry is added or removed; the old file is kept as `*.bak-agent-manager`. Codex may ask you to trust the new hook once.
- Running it again changes nothing. It replaces or removes only its own links; a real folder at a target is left alone. `npm run skill:status` shows what is installed, and `npm run skill:uninstall` removes it.

- An agent names itself with `codex-thread:$CODEX_THREAD_ID` (Codex, in herdr or the app; `$HERDR_PANE_ID` is wrong in Codex shells because Codex agents share one daemon), `$HERDR_PANE_ID` (other herdr agents), `claude-app:$CLAUDE_CODE_HOST_SESSION_ID` (Claude desktop app) or `agy-app:$ANTIGRAVITY_CONVERSATION_ID` (Antigravity app). An agent can also list the agents below it (read only, from `GET /api/snapshot`).
- Agent messages go to the named herdr pane or desktop inbox. An open Codex chat gets an inbox notice through `codex queue`. For a live Claude Code chat, the manager looks up its session IDs and writes a notice to its local inbox socket. Claude's inbound messaging settings govern whether that notice starts a turn. The HTTP 202 receipt confirms storage. `codexNotice: "queued"` and `claudeNotice: "written"` report the notification attempt. An `unconfirmed` notice leaves the message available for normal pickup. The page shows the unread count until the prompt hook or the agent reads the inbox.
- Antigravity gets queued messages from its inbox hook (skill section 5). Worker handoffs require a herdr recipient and a successful delivery before the parent changes.
- Every message and parent change is logged in the registry with its outcome.
- Risk: the skill reads the access token from `~/.config/agent-manager/token`. Any process that reads that file can use the whole API, including typing into herdr panes. Agents already run as you, so this adds little new exposure.

Milestones 1 to 5 are done; Phase 1 (milestone 6) is built. The design and later milestones are in [PLAN.md](PLAN.md).

## Prompt hooks

Desktop-app threads cannot be typed into through herdr, so messages sent to them wait in the local inbox until the thread picks them up:

- **Claude Code and Codex (`UserPromptSubmit` via `scripts/inbox-hook.ts`)**: `npm run skill:install` adds a `UserPromptSubmit` hook to `~/.claude/settings.json` and `~/.codex/hooks.json`. When a prompt is submitted (yours, or the notice that a wake delivers), the hook looks up the session by `session_id` via `GET /api/act/inbox?session=...` and writes `hookSpecificOutput.additionalContext` so the queued text arrives with your prompt.
- **Antigravity (`PreInvocation` via `plugin/hooks/inbox-hook.mjs`)**: Installed with `plugin/` (`plugin/hooks.json`). Before each model call (so several times in one turn; only the first call finds messages, because the inbox call marks them read), the hook reads `conversationId`, calls `GET /api/act/inbox?agent=agy-app:...`, and returns `{ injectSteps: [{ userMessage }] }` when messages are waiting (threads can also check `GET /api/act/inbox` via skill section 5).
- **Fail-open and token safety**: Both hooks use a 2-second timeout and fail open on any error, timeout, missing ID/token, or empty inbox (`scripts/inbox-hook.ts` prints nothing and exits `0`; `plugin/hooks/inbox-hook.mjs` prints `{}` and exits `0`), so they never block prompts. Both read `~/.config/agent-manager/token` only for the local `Authorization` header and never print or log the token.
- **Storage vs. wake notice vs. pickup**:
  1. **Inbox storage**: `POST /api/act/send` persists the message payload in the registry with outcome `queued` (HTTP 202), and the page displays the waiting count.
  2. **Optional native wake notices**: For Codex (`codex queue`) and live Claude sessions (local messaging socket), the server also sends a short notice: the message number plus pickup instructions (read the message from the prompt hook, else once from the inbox with skill section 5). It never contains the message text. In live tests both apps started a turn in an idle thread. For Claude, the send reports `claudeNotice: "delivered"` only when the notice shows up in the receiver's transcript, else `"unconfirmed"`. An `unconfirmed` or missed notice leaves the payload untouched in the inbox.
  3. **Actual pickup**: A queued message is delivered and marked read only when a prompt hook or an explicit `GET /api/act/inbox` call (without `peek=1`) fetches it.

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
| `AM_MAX_AGE_HOURS` | `24` | Hide app sessions and finished subagents with no activity for longer than this. Workstream threads are always read, whatever their age. |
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

## Usage tracking

The server puts `usage` (one entry per provider) on each snapshot and in the `op:"health"` reply, so an orchestrator can prefer the worker whose plan has the most left. Sources: Codex reads the last `rate_limits` event in the newest rollout file under `~/.codex/sessions`; Claude runs `claude -p "/usage" --output-format json` in the background at most every 5 minutes (no MCP servers, no settings, no saved session; it costs no tokens) and reads the 5-hour ("Current session") and weekly ("Current week (all models)") lines; if that fails it falls back to `~/.config/agent-manager/usage/claude.json`, which the Claude status line script writes while a Claude Code terminal session runs (`npm run skill:install`); Antigravity runs `agy -p "/usage" --output-format json` in the background at most every 5 minutes (`command.data.groups`; headroom uses the Gemini group only, because workers run Gemini models, and the note gives the Claude/GPT pool). When a provider needs a new sign-in (seen in its usage output or in a worker pane tail), `authError` is set on its usage entry, the orchestrator's notice says so, and the Main thread of each workstream with a worker on that provider gets one alert per episode. A reading older than 2 hours is stale and counts as unknown. Headroom is 100 minus the highest used percent of a window that has not reset yet (100 when all windows reset, null when unknown or stale).

## Data sources

The app readers use private, undocumented local files. An app update can break them. Each reader is one file in `server/sources/`. When one fails, the other sources still show, and the header chip for that source shows "error".

## Develop

```bash
npm run typecheck
npm test
npm run dev:web
```

`dev:web` starts Vite with hot reload and proxies `/api` to the server on `AM_PORT`. Run `npm start` in another terminal.
