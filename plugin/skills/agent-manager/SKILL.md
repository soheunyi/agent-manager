---
name: agent-manager
description: Report your current task to the local Agent Manager, send a message to another agent through herdr, place a herdr worker you started (orchestrator), direct an orchestrator agent in herdr from a desktop app (Claude, Codex or Antigravity app), as a workstream's orchestrator, keep its idea map (propose ideas, post findings, put agents on ideas), or, as an idea's agent in a desktop app, find your idea and talk to your workstream's orchestrator. Use when you start or switch work, when you start a worker in a herdr pane, or when the user tells you to talk to, direct or wait for an agent in a herdr pane. Not for Claude Task subagents.
---

# Agent Manager

The Agent Manager is a local web page (http://localhost:7777) that shows the user's coding agents grouped by workstream. It shows a "reports to" tree and one task line per agent. Use the commands below to keep the page correct.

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
if [ -n "$HERDR_PANE_ID" ]; then ME="$HERDR_PANE_ID"
elif [ -n "$CLAUDE_CODE_HOST_SESSION_ID" ]; then ME="claude-app:$CLAUDE_CODE_HOST_SESSION_ID"
elif [ -n "$CODEX_THREAD_ID" ]; then ME="codex-app:$CODEX_THREAD_ID"
elif [ -n "$ANTIGRAVITY_CONVERSATION_ID" ]; then ME="agy-app:$ANTIGRAVITY_CONVERSATION_ID"
else ME=""; fi
echo "me: ${ME:-unknown}"
```

`ME` is your own name for the Agent Manager:

- In a herdr pane: your herdr pane ID.
- In the Claude desktop app: `claude-app:<session id>`.
- In the Codex desktop app: `codex-app:<thread id>`.
- In the Antigravity app: `agy-app:<conversation id>`.

If `ME` is empty, do not use sections 2 to 5. Tell the user that the Agent Manager cannot identify this agent and that they can set the task in the page. Section 6 does not need `ME`.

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

## 3. Place a herdr worker that you started (orchestrator only)

Immediately after you start a worker in a new herdr pane, assign it to the idea it works on (or to the whole workstream), with an optional short label for what it does. Without this, the worker shows in "Not linked". Use `op:"assign"` in section 7:

```sh
am_idea "$(jq -n --arg a "$ME" --arg w "<worker pane ID>" --arg i "<idea ID, or omit for the whole workstream>" --arg l "reviewer" '{actor:$a, op:"assign", agent:$w, idea:$i, label:$l}')"
```

There are no roles and no "reports to" links. Do not use `herdr pane report-metadata` labels for the Agent Manager.

## 4. Send a message to another agent

The recipient must run in a herdr pane. Messages to an agent in the Claude, Codex or Antigravity app fail in this version. `<to>` is the recipient's herdr pane ID (for example `w1:p3`), its snapshot key, or its manager ID.

```sh
curl -sS -X POST "$AM/api/act/send" -H "$AM_AUTH" -H "Content-Type: application/json" \
  -d "$(jq -n --arg f "$ME" --arg to "<to>" --arg t "The tests in test/parser pass. Review the diff." '{from:$f, to:$to, text:$t}')"
```

The result has an `outcome` field:

- `submitted`: herdr typed the message into the recipient's pane.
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
- Send work only to the agent that the user named. That agent starts and directs its own workers.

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

- Put a worker on an idea (one idea per worker), with an optional short label for what it does (for example "reviewer", "runner"). Omit `idea` for work on the whole workstream. Do this for every worker you start (section 3). You cannot assign Main, an idea's thread or another workstream's agents.

  ```sh
  am_idea "$(jq -n --arg a "$ME" --arg w "<agent pane ID>" --arg i "<idea ID>" --arg l "reviewer" '{actor:$a, op:"assign", agent:$w, idea:$i, label:$l}')"
  ```

Rules:

- When the user (through the UI agent) or a message from the Agent Manager asks you to start work on an idea, decide which agent works on it, start or reuse that agent, assign it to the idea, and set the idea to `active`.
- When a worker reports a result, post it as a finding on its idea.
- Propose a new idea only for a real new direction, not for each task.

## 8. Idea agent: your idea and your orchestrator

The user links one desktop-app thread to each idea of a workstream's idea map. That thread is the idea's agent: it thinks about the idea and is the user's chat for it. The workstream's Main thread is the agent of the root idea (the whole topic). If the user's message is about your idea, use this section.

Find your idea and your orchestrator (read only):

```sh
curl -sS "$AM/api/act/whoami?agent=$(jq -rn --arg m "$ME" '$m|@uri')" -H "$AM_AUTH" | jq .
```

The reply gives your `workstream`, your `idea` (name, status, description), `isMain`, and the `orchestrator` with its herdr `pane`.

Rules:

- Talk only to your workstream's orchestrator, with the commands in section 6 and its `pane`. Do not message other idea agents or workers directly.
- Ask the orchestrator for work that needs agents (runs, experiments, reviews). It starts and directs the workers and records results on the map.
- Report to the user in plain language: what you found and what you need from them. Do not paste the messages between agents.
- Do not write to the idea map yourself. To propose a new idea or a status change, ask the orchestrator; the user approves it on the map.
- If `orchestrator` is null, tell the user that the workstream has no orchestrator; the user can start one on the workstream card.
