# Agent identity: key agents by session, not by pane

Status: decided, 2026-12-04 (user interview Q1 to Q11, see "Decisions"). Nothing is built.

## Problem

An agent is a conversation: one product (Claude, Codex, Antigravity app, agy CLI) and one session ID.
A herdr pane is only the place where that session runs now. A session can leave its pane (crash, close,
resume in another pane), and a pane can hold a different session later.

Today the manager treats a herdr pane as the agent in several places. This caused these problems
(all seen on 2026-12-04):

1. agy session flicker: herdr reported a new session ID for the same agy pane about every 10 s. The
   registry made a new record each time and sent false "stopped" notices. A same-pane rule patched this
   (`matchHerdr`, commit ab737da). The old flicker left about 15 junk "step0" records for w8:p8.
2. Duplicate worker: the orchestrator opened w8:pF for a session that already ran in w8:pE. herdr gave
   no session ID for w8:pE, and nothing else compared sessions.
3. Wrong title: the agy CLI pane w6:pK showed as "agy". Its chat is "Paper Framing Project Discussion"
   in the agy CLI's own store. The manager takes a herdr agent's title from the pane title.
4. Idle workers ignored: on 2026-12-04 the orchestrator split 3 new panes (w8:pG, pH, pJ) while 4
   assigned workers were idle (w8:p4, p6, p8, pE). Its reason: the idle panes ran another model tier.
   A worker keeps its old label ("step0", "board-seat-start") after its task ends, and the manager has
   no "free for new work" state, so an idle worker looks taken.
5. Two ways to name one kind of thing: a desktop chat is keyed by its session ID
   (`codex-app:<thread>`), but a herdr agent is keyed by its pane (`herdr:w6:pK`).

## Current state (facts from the code)

- Registry table `agents`: `id` (UUID), `source`, `external_id`, `agent_session`, `pane_id`, `kind`,
  `created_at`, `last_seen_at`, `ended_at`, `title`, `cwd`.
- Every other table (messages, workstream threads, ideas, tasks, status events, board seats) points at
  `agents.id`. No table stores a pane ID as a reference. So the identity change does not have to rewrite
  references; it changes which row a live view matches.
- Desktop apps match by `source` + `external_id` (`matchExternal`).
- herdr agents (`matchHerdr`): for agy, a live row in the same pane first; then the row with the same
  `agent_session`; then a live row in the same pane with the same kind; else a new row.
- View keys: `herdr:<pane>` for live herdr agents, `stopped:<row id>` for stopped ones,
  `<source>:<external id>` for desktop chats.
- Addresses in the API: `/api/act/*` takes pane IDs (`w8:p1`), snapshot keys and manager IDs.
  Codex agents already name themselves by session (`codex-thread:<thread id>`).
- Registry today (read only, 2026-12-04): 75 herdr rows (17 live), 36 with a session ID, 39 without.

## Target model

1. Identity: one registry row per product + session ID. The product is one of `claude`, `codex`,
   `agy-app`, `agy-cli`. (herdr kind `agy` is the agy CLI. The agy CLI and the Antigravity app keep
   separate stores, and `agy --conversation <app id>` fails, so they are different products.)
2. Location: a separate field that can change. One of:
   - herdr pane (live; reach it with `herdr agent prompt`),
   - desktop app (reach it through the queue and the native notice),
   - none (stopped; Open resumes it).
3. Title and last activity: read from the product's own store by session ID, whatever the location.

| Product | Session ID | Title and activity source |
|---|---|---|
| claude | Claude Code session ID (`cliSessionId` in the Claude app) | Claude app sessions; for CLI-only sessions, the session file |
| codex | thread ID | Codex thread store (already read by `codexApp.ts`) |
| agy-app | conversation ID | `~/.gemini/antigravity/conversation_summaries.db` (already read) |
| agy-cli | conversation ID | `~/.gemini/antigravity-cli/conversation_summaries.db` (new, read only) |

## Server dispatch

Decided with the user on 2026-12-04 (after the incident in problem 4). The server, not the orchestrator,
starts and places workers. Starting a new worker pane is allowed only when no worker slot is free.

1. New op `op:"dispatch"` (a new op; existing ops keep their names and parameters). Input: brief, idea
   (or the whole workstream), label, optional `followUp` (the earlier task or worker this continues),
   optional kind and model.
2. Orchestrator states intent only: `followUp` or a new task. The server cannot judge whether a brief
   continues earlier work, so the orchestrator says so.
3. Reuse or fresh, decided by the server:
   - Follow-up and the earlier worker is available and idle for less than 15 minutes (likely warm prompt
     cache): type the brief into the same chat.
   - Follow-up and the worker is cold (15 minutes or more) or busy: a fresh session in a slot. The server
     adds a handoff to the brief: the earlier worker's final summary and the files it changed
     (`git diff --stat`).
   - New task: always a fresh session in an available slot.
   - The 15-minute window is a guess at the prompt-cache life. Tune it with the usage rings.
4. Slot choice: an available slot of the asked kind. If the slot runs another model, restart the agent in
   that slot with the asked model. The usage rule overrides the asked provider when it has under 10%
   left (prefer the provider with the most headroom; never a provider with a sign-in error).
5. Available slot: a worker that dispatch started, idle or done, whose last turn ended and with no message
   waiting. The old label is history, not "taken".
6. Cap: 6 workers per workstream. No slot free and at the cap: queue the task and send it to the first
   slot that frees up. The orchestrator sees it as queued. Below the cap with no free slot: open a new
   slot.
7. Dispatch only: the skill forbids the orchestrator to run `herdr pane split` or `herdr agent start` for
   workers. The server alerts Main once about any agent pane in the workstream's workers tab, or any
   worker assign, that dispatch did not start.
8. Worker panes live in a "workers" herdr tab per workstream (like the advisory-board tab).
9. The server marks each session it starts as a worker session (provenance). This is what lets the page
   hide workers (next section).
10. Existing hand-started workers (w8:p4, w8:p6, w8:p8, w8:pE): close them when dispatch ships. Dispatch
    opens new slots as needed.
11. Main's briefs name what to do, not which panes; until dispatch ships, they name the idle panes and
    never allow fresh ones.

## Worker visibility

The user does not pick worker chats, so the page hides them. Workers show only where the user must act.

1. Default: dispatch workers and native subagents (Codex or Claude helpers) are not in the Following list
   and not in any thread picker.
2. One status line per workstream card, for example "2 working, 1 queued". A click opens a read-only list
   of the workers.
3. Exceptions surface at once: a blocked worker (approval or question) alerts Main, as today, and shows a
   page banner with a "Go to pane" button. Sign-in errors and a worker that stops twice also alert Main.
4. History: each finding links the worker chat that produced it. Open shows or resumes it.
5. Workers can never be Main or an idea thread. The pickers refuse them and the server refuses
   `addThread` for a dispatch worker (HTTP 409).
6. Headless runs that the manager starts (for example `agy -p` for usage reads or board inner thoughts)
   are tagged at creation and never listed.
7. Hiding the user's own old chats is a separate topic, not in this plan.

## Matching rules

For each live herdr view:

1. If herdr reports a session ID and the product is not agy-cli: match the row with that product and
   session. Set its location to the pane.
2. agy-cli: herdr's session ID can be wrong (flicker). Keep today's rule: a live row in the same pane
   keeps its first session. A new session ID is accepted only if the agy-cli store shows that
   conversation was used in this pane's folder after the pane's row started. (To check: can the store
   tell us this? See open question 3.)
3. No session ID: match a live row in the same pane with the same product, as today. Mark the row
   "session unknown" so the orchestrator's revive check also compares pane titles and launch arguments
   (the w8:pE / w8:pF case).
4. When a pane's session ends and a new one starts in it, the old row gets location "none" and the new
   session gets its own row.

A session seen both in a desktop app and in a herdr pane is one row. Its location is the pane while
the pane is live (herdr prompt is the more direct route). The page shows both "Open in app" and
"Go to pane". The rule from the board plan still applies: two front ends that both continue one
session lose each other's turns, so the page warns when both are active.

## What stays the same

- API names and parameters do not change. Pane IDs stay valid as addresses: the server maps a pane ID
  to the row whose location is that pane.
- View `key` format stays the same in step 1 (`herdr:<pane>`). A view gains a `session` field
  (product + session ID). Whether keys change later is open question 1.

## Migration (needs the user's approval before it runs)

The registry already has stable row IDs, so the migration only merges and cleans rows:

1. Dry run first: a script lists what it would change and changes nothing.
   - herdr rows that share a product + session with another row (merge into the oldest; move idea links,
     labels, thread membership and messages to the kept row).
   - Ended herdr rows with no session, no idea link, no thread membership and no messages (junk from the
     flicker). Delete or keep: open question 2.
2. The user reads the dry-run output and approves.
3. Back up `registry.db`, then run it.

## Build steps

1. agy-cli titles: read the agy-cli `conversation_summaries.db` by session for herdr agy panes (title and
   last activity). Small, read only, useful under either model.
2. `session` field on views and a product + session index in the registry. Matching uses it (rules 1-4).
   New tests only.
3. Location as its own field; the page and `reach` use it. Pane ID lookup goes through it.
4. Migration script (dry run, then the approved run).
5. Revive check compares sessions, pane titles and launch arguments.
6. Server dispatch (section "Server dispatch"): op:dispatch, slots, warm reuse, handoff, cap and queue,
   workers tab, provenance tag, skill text, alert on hand-started workers.
7. Worker visibility (section "Worker visibility"): hide workers and subagents, workstream status line,
   blocked banner, finding links, picker and addThread refusal, headless tag.

## Tests (new files only)

- A session that moves from pane A to pane B keeps one row, its idea link and its label.
- A new session in an old pane gets a new row; the old row is stopped.
- agy flicker: the pane keeps its first session (existing test file stays as is).
- The same Codex thread in the Codex app and in a herdr pane is one row.
- agy-cli title shows for a herdr agy pane; no row in the store keeps the pane title.
- Migration dry run lists merges and changes nothing.
- Dispatch: a new task goes to an available slot, never a new pane while one is free.
- Dispatch: a follow-up within 15 minutes reuses the chat; after 15 minutes it gets a fresh session and the
  handoff.
- Dispatch: at the cap of 6 with no free slot, the task is queued and sent when a slot frees up.
- Dispatch: a slot with another model is restarted with the asked model, in the same pane.
- Visibility: dispatch workers and subagents are absent from the Following list and the pickers; addThread
  refuses a dispatch worker.

## Risks

- Reconcile runs every 5 s and on every herdr event. A wrong match moves an idea link to the wrong
  agent. Step 2 needs tests for every rule above before it ships.
- The agy-cli store format is not documented and can change. Read it defensively; fall back to the pane
  title.
- Claude app sessions and Claude CLI sessions: the app's `cliSessionId` can be missing. Then the two stay
  separate rows, as today.

## Decisions

| # | Topic | Decision |
|---|---|---|
| Q1 | View keys | Session keys now: `<product>:<session>` (for example `agy-cli:b6323ee2-...`). Pane IDs stay valid as addresses in the API. |
| Q2 | Junk rows | Delete after a dry run that the user approves, with a backup of `registry.db` first. |
| Q3 | New chat in an agy CLI pane | A new chat (for example `/new` or `/resume`) is a new agent. Tell a real new chat from herdr's flicker with the agy-cli store. |
| Q4 | Same session in an app and a pane | The pane wins as the location while it is live. |
| Q5 | No session ID yet | Temporary key `pane:<pane id>`. When herdr reports the session, re-key the row to `<product>:<session>` and keep its links. |
| Q6 | App and pane joins | Not needed: the user rarely opens one chat in both. Desktop-app rows and herdr rows stay separate; no Claude `cliSessionId` or Codex thread join. |
| Q7 | Branch | `agent-identity`, created from `advisory-board` (with its uncommitted herdr-threads, send-when-idle and picker work). |
| Q8 | Builders | agy Hydrogen High workers through the orchestrator for matching and migration; Hydrogen Medium for titles. Main reviews every diff. |
| Q9/Q10 | Checkout | The main checkout, on `agent-identity`. The live server keeps the advisory board. The user restarts only when Main says a step is ready. |
| Q11 | Delivery | One build step per round: build, review, the user restarts and tries it, then the next step. |
| Q12 | Who starts workers | The server, through op:dispatch only. The orchestrator states intent (new task or follow-up). |
| Q13 | Full slots | Queue at the cap. Cap: 6 workers per workstream. |
| Q14 | Warm reuse | 15 minutes. Cold follow-ups get a fresh session plus a summary and changed-file handoff. |
| Q15 | Model | The orchestrator may ask for a kind and model; the server fits it to a slot (restart in place). |
| Q16 | Visibility | Workers and subagents hidden; one status line per workstream; blocked banner with Go to pane; findings link worker chats; workers can never be threads. |
| Q17 | Panes | A workers tab per workstream. Close the current hand-started workers when dispatch ships. |

Effects on the sections above:

- "Target model" and "Matching rules": a session seen in both an app and a pane stays two rows (Q6). The
  "one row" rule and its test are dropped.
- "What stays the same": view keys change in step 2 (Q1). The page code and any saved state that uses keys
  move to the new keys in the same step.
- Matching rule 2 (agy-cli): accept a new session in a live pane when the agy-cli store shows a new
  conversation in that pane's folder that started after the pane's current one (Q3). Conversations that the
  manager itself makes with `agy -p` must not count; step 2 finds how to tell them apart.
