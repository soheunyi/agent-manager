---
name: agent-manager
description: Report your current task to the local Agent Manager, send a message to another agent through herdr, place a herdr worker you started (orchestrator), direct an orchestrator agent in herdr from a desktop app (Claude, Codex or Antigravity app), as a workstream's orchestrator, keep its idea map (propose ideas, post findings, put agents on ideas), or, as an idea's agent in a desktop app, find your idea and talk to your workstream's orchestrator. Use when you start or switch work, when you start a worker in a herdr pane, or when the user tells you to talk to, direct or wait for an agent in a herdr pane. Not for Claude Task subagents.
---

# Agent Manager

The Agent Manager is a local web page (http://localhost:7777) that shows the user's coding agents grouped by workstream. It shows the idea map of each workstream, the place of each agent, and one task line per agent. Use the commands below to keep the page correct.

Rules:

- Use only the commands in this file. Do not call other Agent Manager URLs.
- Do not show the token to the user. Do not write the token to a file.
- If a command returns an error, tell the user the error text. Do not try again more than one time.
- A Claude Task subagent must not use this skill. It has the same environment as its parent, so it would act as its parent.

## 1. Set the variables

Run this block one time in each shell before the other commands:

```sh
AM="http://localhost:${AM_PORT:-7777}"
AM_AUTH="Authorization: Bearer $(cat ~/.config/agent-manager/token)"
if [ -n "$CODEX_THREAD_ID" ]; then ME="codex-thread:$CODEX_THREAD_ID"
elif [ -n "$HERDR_PANE_ID" ]; then ME="$HERDR_PANE_ID"
elif [ -n "$CLAUDE_CODE_HOST_SESSION_ID" ]; then ME="claude-app:$CLAUDE_CODE_HOST_SESSION_ID"
elif [ -n "$ANTIGRAVITY_CONVERSATION_ID" ]; then ME="agy-app:$ANTIGRAVITY_CONVERSATION_ID"
else ME=""; fi
echo "me: ${ME:-unknown}"
```

`ME` is your own name for the Agent Manager:

- Codex (in a herdr pane or in the Codex desktop app): `codex-thread:<thread id>`. Do not use `$HERDR_PANE_ID` in Codex: all Codex agents in herdr share one Codex background process, so `$HERDR_PANE_ID` in a Codex shell can name another agent's pane. The Agent Manager finds your pane from your thread's name. If it cannot (the reply says to use your pane ID), set `ME` to the herdr pane ID given in your first prompt.
- Other agents in a herdr pane: your herdr pane ID.
- In the Claude desktop app: `claude-app:<session id>`.
- In the Antigravity app: `agy-app:<conversation id>`.

If `ME` is empty, do not use sections 2 to 4. Tell the user that the Agent Manager cannot identify this agent and that they can set the task in the page. Section 6 does not need `ME`.

Use `localhost`, not `127.0.0.1`: some agent sandboxes refuse addresses written as a bare IP ("Direct IP access is not allowed").

If your terminal sandbox blocks a call to the Agent Manager or to `herdr` (the request is refused, cannot connect, or returns "Port 7777 not allowed for HTTP" / HTTP 403), run only that command again outside the sandbox. Your app then asks the user for approval.

Outside the sandbox, some apps (for example Antigravity) still set proxy variables in the shell, so `curl` still goes through the app's proxy and gets the same 403. Only in a command that the user approved to run outside the sandbox, add `--noproxy localhost` to each `curl` call to the Agent Manager:

```sh
curl --noproxy localhost -sS "$AM/api/act/whoami?agent=..." -H "$AM_AUTH"
```

Do not use `--noproxy` inside the sandbox, for other hosts, or without the user's approval. Do not try other ways around the sandbox (for example a different address or changing proxy variables).

If `curl` cannot connect outside the sandbox either, the Agent Manager is not running. Tell the user. Do not start the server yourself.

## 1b. See the agents of your workstream (read only)

There is no "reports to" tree. Each agent has a place: Main, an idea's thread, the orchestrator, a worker for an idea, or a subagent of a thread.

- As the orchestrator: `op:"list"` in section 7 lists the ideas and every agent of your workstream with its place.
- As an idea's thread or Main: section 8 (`whoami`) tells you your idea and your orchestrator.
- Any agent, all agents with their pane IDs (for example to find a pane ID that the user names by title):

```sh
curl -sS "$AM/api/snapshot" -H "$AM_AUTH" | jq -r '.agents[] | [(.herdr.paneId // .stopped.paneId // .key), .status, .title, (.task.text // "")] | @tsv'
```

## 2. Report your current task

Do this when you start a task and when you switch to a different task. Write one line of 300 characters or fewer. Write what you work on, not your status.

```sh
curl -sS -X POST "$AM/api/act/task" -H "$AM_AUTH" -H "Content-Type: application/json" \
  -d "$(jq -n --arg a "$ME" --arg t "Prove the bound in lemma 3" '{agent:$a, task:$t}')"
```

To clear your task, send an empty string as the task.

## 3. Dispatch and manage workers (orchestrator only)

Never run `herdr pane split` or `herdr agent start` to start workers. The Agent Manager server starts, places (in the workstream's `"workers"` tab), reuses, and restarts every worker through `op:"dispatch"` (section 7). The server alerts Main if a hand-started agent pane appears in the `"workers"` tab or if `op:"assign"` links a worker that dispatch did not start.

State intent only when calling `op:"dispatch"`:

- Give `brief` (end it with `Finish with a short summary of what you changed and what is not done.`), `label` (a short task tag), optional `idea` (omit for the workstream root), optional `followUp` (earlier pane ID, session ID, or task/label when continuing prior work), and optional `kind` / `model`.
- New tasks (no `followUp`) always get a fresh session in an available dispatch slot (never a new pane while a slot is free).
- `followUp` reuses the same chat when the earlier worker is available and idle for under 15 minutes; otherwise (`>= 15` minutes or busy/stopped) the server starts a fresh session with a handoff (final summary and `git diff --stat`).
- Defaults: without `kind`, the server picks the provider by usage (next rule). It uses that provider's default model and effort for the task's tier from `config/worker-defaults.json` in the Agent Manager repository (read it with `cat`). Do not name models; choose a tier. The server ignores a `model` you send while that file sets defaults, and the reply then has `modelIgnored`. Give `kind` only when the user asks for a specific provider. The same file holds the orchestrator defaults, which the server uses when it starts an orchestrator.
- Tier: `tier` is `"light"` (the default; cheaper models) or `"heavy"` (stronger, more expensive models). Light is the normal choice. Use `"heavy"` only for: a design decision or a change across several modules; a bug with an unknown root cause; concurrency, data-safety or migration code; security-sensitive code; or a task you cannot specify precisely in the brief. Use light for: a precise brief, mechanical edits, tests, docs, small fixes, review follow-ups, and UI work against a clear spec. With `"heavy"`, `tierReason` (one line on why) is required. The result shows the `tier` applied. If the result has `tierDowngraded: true`, the provider's usage was low and the worker runs light.
- Escalate, do not start heavy: if a light worker's result fails your review, dispatch the fix with `followUp` and `tier: "heavy"`.
- If a free slot runs another model or kind, the server restarts it in place with the asked or default model.
- Usage rule: prefer healthy providers with headroom. If the asked provider has under 10% headroom or an `authError`, the server overrides to the healthy provider with the most headroom and never selects a provider with `authError`.
- Cap is 6 workers per workstream. At the cap with no free slot, `op:"dispatch"` returns `{"queued":true,"position":...}` and drains automatically in FIFO order as dispatched workers finish turns.

Dispatch work. Do not wait for it:

1. Call `op:"dispatch"` (section 7) with your `brief` ending in:

   ```text
   Finish with a short summary of what you changed and what is not done.
   ```

2. End your turn. Do not run `herdr agent wait` on a worker. Do not poll its pane. The workers do not report. The Agent Manager server tells you when a worker's turn ends.
3. The server notice is your main signal. It is a prompt that starts with `[Agent Manager] worker status:`. It includes the last 40 lines of the worker's pane. The server holds ordinary turn ends while you are working and sends them together when you finish (or sends at once when you are idle). A blocked worker or a stopped worker is sent at once, and it flushes the batch.
4. When a notice shows a finished turn: read the tail. If you need more, run `herdr agent read <pane ID> --lines 60`. Post the result as a finding on the worker's idea (section 7). Send the idea's thread a short note with section 4 only if the user needs to know or decide something (see "Messages to the user's threads" in section 7). To continue that worker's work, call `op:"dispatch"` with `followUp`.
5. When a notice shows a blocked worker: do not answer the approval. The server already alerted the user. Only the user answers approvals.
6. When a notice shows a stopped worker: do not run `herdr pane split` or `herdr agent start`. To continue the task, call `op:"dispatch"` with `followUp` (carrying a fresh-session handoff), or take the dead worker off the map with `op:"unassign"` if no continuation is needed. If a worker stops twice or has a sign-in error, tell the workstream's Main thread (the user) with section 4 and do not dispatch onto that provider until the user signs in.
7. Each time you wake, run `op:"health"` first. Handle the other problems: an idle worker with no result, messages to a thread that stay unread, and send errors.
8. When something unexpected happens, write a short incident report. Examples: a worker stops without a reason, `op:"dispatch"` or another command returns an error you do not understand, the server does something this file does not describe, or a message is lost. Do this before you continue or retry.
   - Write one Markdown file to `~/.config/agent-manager/incidents/<YYYY-MM-DD-HHMM>-<short-slug>.md` (make the folder if it is missing).
   - Write 20 lines or fewer, with these headings: **What happened** (one or two sentences), **Expected**, **Evidence** (pane ID, idea ID, the exact command, the exact error text, and up to 15 relevant lines from `herdr agent read`), **What you did next**.
   - Do not put the token, a URL with the token, or other secrets in the report.
   - Send the file path to the workstream's Main thread in one line with section 4.
   - Do not try to fix the Agent Manager yourself. The report is for the user to look at.

UI threads (Main and idea threads in a desktop app) never start a worker, never prompt a worker, and never wait for a worker. They talk only to the orchestrator (section 6).

## 4. Send a message to another agent

`<to>` is the recipient's herdr pane ID (for example `w1:p3`), its snapshot key, or its manager ID. The recipient can run in a herdr pane or in the Claude, Codex or Antigravity app.

```sh
curl -sS -X POST "$AM/api/act/send" -H "$AM_AUTH" -H "Content-Type: application/json" \
  -d "$(jq -n --arg f "$ME" --arg to "<to>" --arg t "The tests in test/parser pass. Review the diff." '{from:$f, to:$to, text:$t}')"
```

The Agent Manager first checks that the recipient still runs; if herdr lists no agent in its pane (for example it crashed to a bare shell), nothing is typed and you get an error. The result has an `outcome` field:

- `submitted`: herdr typed the message into the recipient's pane.
- `queued`: the manager stored the message for the desktop thread. For Codex, `codexNotice: "queued"` means the native CLI accepted an inbox notice. For Claude, `claudeNotice: "written"` means the manager wrote the notice to the session socket. The receiving session decides when it can process the notice. If the notice is `unconfirmed`, the inbox still holds the message for pickup. Send only once. The page shows the number awaiting pickup.
- `error`: the message was not delivered. The `error` field gives the cause. Tell the user. Do not send it again by a different route.

## 6. Direct an orchestrator in herdr from a desktop app

Use this section when you run in a desktop app (Claude, Codex or Antigravity app), not in a herdr pane, and the user tells you to work with an agent in a herdr pane. herdr's own skill does not apply outside a herdr pane. The user gives you the pane ID of the agent (for example `w6:p1`). It is on the agent's row in the Agent Manager page.

1. Send a task and wait until the agent stops working:

   ```sh
   herdr agent prompt <pane ID> "<task>" --wait
   ```

2. Read the agent's reply:

   ```sh
   herdr agent read <pane ID> --lines 80
   ```

3. If the reply is not complete because the agent is still working, wait again and read again:

   ```sh
   herdr agent wait <pane ID> --timeout 600000
   herdr agent read <pane ID> --lines 80
   ```

Rules:

- Nothing wakes you when the agent finishes. Wait and read in the same turn before you answer the user.
- If herdr reports that the agent is blocked, the agent waits at an approval or a question in its pane. Tell the user. Do not answer it with `herdr agent send-keys`.
- If your command time limit stops a wait, tell the user and wait again when the user asks.
- Send work only to your workstream's orchestrator (or to the agent that the user named, if it is an orchestrator). That agent starts and directs its own workers.
- You are a UI thread: you talk with the user, and the orchestrator handles all work between agents. Do not start, split, prompt, wait on or close worker agents yourself (`herdr agent start`, `herdr pane split`, `herdr agent prompt` or `herdr agent wait` to a worker, `herdr pane close`). This applies also when the user asks you to "spawn", "start" or "use" workers: send that request to your workstream's orchestrator, then report its result to the user. If the workstream has no orchestrator, tell the user and do not act as one.

## 7. Orchestrator: keep the idea map

Use this section only if you are a workstream's orchestrator (your role in the Agent Manager is `orchestrator`). The Agent Manager refuses these commands from other agents.

The idea map is a tree of research ideas for your workstream. The workstream itself is the root. You are the only agent that writes to it: workers report to you, and you record their ideas and results here. The user's UI agent talks to you and reports to the user.

All commands use this helper (run section 1 first):

```sh
am_idea() { curl -sS -X POST "$AM/api/act/idea" -H "$AM_AUTH" -H "Content-Type: application/json" -d "$1"; echo; }
```

- See the map (idea IDs, parents, status, pending changes):

  ```sh
  am_idea "$(jq -n --arg a "$ME" '{actor:$a, op:"list"}')"
  ```

- Propose a new idea. Omit `idea` to put it under the root, or give a parent idea ID. It stays pending until the user accepts it on the map. You cannot add sub-ideas to a pending idea.

  Always give `why`: 1 to 3 sentences that tell the user why this idea is worth their time (what you saw that suggests it). Also give `plan`: a detailed plan in markdown (goal, steps, data and methods, how to tell if it worked, rough cost). The user reads both on the map before deciding. Write the plan to a file first and pass the file's contents:

  ```sh
  am_idea "$(jq -n --arg a "$ME" --arg p "<parent idea ID>" --arg n "Entropic regularization of the OT cost" \
    --arg d "One-line summary of the idea" --arg w "Why: what you saw that suggests it" --rawfile plan /path/to/plan.md \
    '{actor:$a, op:"propose", idea:$p, name:$n, description:$d, why:$w, plan:$plan}')"
  ```

- Add or replace the reason and plan of an idea you proposed (for example one you proposed without them; the map shows "No reason given" until you do):

  ```sh
  am_idea "$(jq -n --arg a "$ME" --arg i "<idea ID>" --arg w "Why: ..." --rawfile plan /path/to/plan.md '{actor:$a, op:"explain", idea:$i, why:$w, plan:$plan}')"
  ```

- Post a finding (one line of 500 characters or fewer: a result or conclusion, not a status). Omit `idea` for the root. Findings show at once.

  ```sh
  am_idea "$(jq -n --arg a "$ME" --arg i "<idea ID>" --arg t "Lineage-aware cost lowers error by 12% on dataset X" '{actor:$a, op:"finding", idea:$i, text:$t}')"
  ```

- Change an idea's status: `active` and `open` apply at once; `done` and `dropped` wait for the user's approval. For `done` and `dropped`, always give `why` (what was found, or why to stop).

  ```sh
  am_idea "$(jq -n --arg a "$ME" --arg i "<idea ID>" --arg w "The 3-dataset comparison is complete: lineage cost wins on 2 of 3" '{actor:$a, op:"status", idea:$i, status:"done", why:$w}')"
  ```

- Dispatch a worker (the only supported way to start, reuse, or restart workers; never run `herdr pane split` or `herdr agent start` for workers). Omit `idea` for the workstream root; pass `followUp` (earlier pane ID, session ID, or task/label) when continuing prior work. Choose `tier` with the rule in section 3 (light is the default):

  ```sh
  am_idea "$(jq -n --arg a "$ME" --arg i "<idea ID>" --arg l "reviewer" --arg b "Check the diff for regressions. Finish with a short summary of what you changed and what is not done." \
    '{actor:$a, op:"dispatch", idea:$i, label:$l, brief:$b}')"
  ```

  Escalating a continuation to the heavy tier (`tierReason` is required with `"heavy"`):

  ```sh
  am_idea "$(jq -n --arg a "$ME" --arg i "<idea ID>" --arg l "reviewer" --arg f "reviewer" --arg r "light result missed the race in reconcile" --arg b "Address the remaining edge case." \
    '{actor:$a, op:"dispatch", idea:$i, label:$l, followUp:$f, tier:"heavy", tierReason:$r, brief:$b}')"
  ```

  Returns `{decision, pane, kind, model, tier, ...}` (`reuse-chat`, `fresh-session`, or `new-slot`; `tierDowngraded: true` when low usage forced light) or `{queued:true, position, id, reason}` when all 6 workstream slots are busy.

- Put an existing worker on an idea (one idea per worker), with an optional short label for what it does (for example "reviewer", "runner"). Omit `idea` for work on the whole workstream. Do not manually start workers to assign them: `op:"dispatch"` assigns dispatched workers automatically, and the server alerts Main if `op:"assign"` links a worker that dispatch did not start. You cannot assign Main, an idea's thread or another workstream's agents.

  ```sh
  am_idea "$(jq -n --arg a "$ME" --arg w "<agent pane ID>" --arg i "<idea ID>" --arg l "reviewer" '{actor:$a, op:"assign", agent:$w, idea:$i, label:$l}')"
  ```

- Check the health of your workstream: every worker and thread with its state, and a list of problems (`worker-blocked`, `worker-stopped`, `worker-idle`, `thread-waiting`, `thread-stopped`, `send-error`). Run it each time you wake:

  ```sh
  am_idea "$(jq -n --arg a "$ME" '{actor:$a, op:"health"}')" | jq '.problems'
  ```

- Take a worker off the map (for example one that stopped or crashed):

  ```sh
  am_idea "$(jq -n --arg a "$ME" --arg w "<agent pane ID or key>" '{actor:$a, op:"unassign", agent:$w}')"
  ```

Reporting to the user's threads (Main and idea threads). `op:"list"` gives each agent a `reach`:

- `{"via":"herdr"}`: send with section 4 (or `herdr agent prompt`).
- `{"via":"queue","to":...}`: a desktop-app thread. Send with section 4 to `to`; the outcome is `queued`. `pickup` says when the thread gets it: `next-prompt` (with the user's next prompt there) or `inbox-check` (an Antigravity thread; its inbox hook also adds the message with the user's next prompt there). The manager sends the native notice automatically when `notice` is `codex-queue` or `claude-socket`.
- `{"via":"none"}`: a stopped agent. Post your result as a finding on its idea; the user sees it on the map.

Messages to the user's threads. The user reads Main and idea threads in their own chat app and wants them to stay clean:

- Put the details (numbers, CIs, file paths, logs) in a finding on the idea (section 7), not in the message.
- Write 1 or 2 plain sentences: the result or the decision you need, then "Details are on the map." No tables, no lists of files.
- Send only when the user needs to know or decide something. Do not send acknowledgments, routine status or "started" notes.
- Combine results that arrive together into one message.

Rules:

- Coordinate routing, dependencies, handoffs, and blockers. Leave execution with the agent responsible for each task, including while it waits for pickup.
- Before dispatching idea work, run `op:"list"` again. Match the idea ID to its linked thread (`place:"idea"`) and check its assigned workers (`place:"worker"`). Use the current recipient’s `reach`. Delegate to the linked thread or an appropriate assigned worker, or use `op:"dispatch"` when work needs a server-managed worker. Set the idea to `active` when work begins.
- If the same task is queued for or underway with a different recipient, flag the discrepancy to Main before prompting either agent. Identify the idea, the linked agent, the other recipient, and the outstanding request. To inspect a desktop inbox without marking messages read, use `GET /api/act/inbox?agent=<recipient-ref>&peek=1`. Match the request by sender, text, and time. A queued request is awaiting pickup. If it is absent, check for a reply or work product and report any uncertainty about whether execution began.
- Agree on one owner before a handoff. Follow an explicit ownership decision from the user. If the previous recipient can still act on a stale request, coordinate its withdrawal or stand-down before dispatching the same task elsewhere. Carry any existing results forward. Keep the orchestrator out of the execution role and avoid parallel copies.
- Collect the owner's result, record the finding on the idea, and send Main a synthesis with any unresolved blocker or decision.
- Propose a new idea only for a real new direction, not for each task.

## 8. Idea agent: your idea and your orchestrator

The user links one desktop-app thread to each idea of a workstream's idea map. That thread is the idea's agent: it thinks about the idea and is the user's chat for it. The workstream's Main thread is the agent of the root idea (the whole topic). If the user's message is about your idea, use this section.

Find your idea and your orchestrator (read only):

```sh
curl -sS "$AM/api/act/whoami?agent=$(jq -rn --arg m "$ME" '$m|@uri')" -H "$AM_AUTH" | jq .
```

The reply gives your `workstream`, your `idea` (name, status, description), `isMain`, and the `orchestrator` with its herdr `pane`.

Read the messages that the orchestrator queued for you. Claude Code, Codex and Antigravity threads get them added to the user's prompt automatically (a block that starts with `[Agent Manager]`). Do not check the inbox at the start of each turn. If a one-line notice (`[Agent Manager] Inbox message #N is waiting.`) arrives without the messages, run the command below once. Also run it if the user asks you to check. An empty inbox means the messages were already picked up. The call marks the messages as read:

```sh
curl -sS "$AM/api/act/inbox?agent=$(jq -rn --arg m "$ME" '$m|@uri')" -H "$AM_AUTH" | jq -r .text
```

Each message names its sender's ref. To reply, send to that ref with section 4.

Rules:

- Talk only to your workstream's orchestrator, with the commands in section 6 and its `pane`, or with section 4. Do not message other idea agents or workers directly.
- You are a UI thread: you talk with the user, and the orchestrator handles all work between agents. Do not start, split, prompt, wait on or close worker agents yourself (`herdr agent start`, `herdr pane split`, `herdr agent prompt` or `herdr agent wait` to a worker, `herdr pane close`). This applies also when the user asks you to "spawn", "start" or "use" workers: send that request to your workstream's orchestrator, then report its result to the user. If the workstream has no orchestrator, tell the user and do not act as one.
- Ask the orchestrator for work that needs agents (runs, experiments, reviews). It starts and directs the workers and records results on the map.
- Report to the user in plain language: what you found and what you need from them. Do not paste the messages between agents.
- Do not write to the idea map yourself. To propose a new idea or a status change, ask the orchestrator; the user approves it on the map.
- If `orchestrator` is null, tell the user that the workstream has no orchestrator; the user can start one on the workstream card.
