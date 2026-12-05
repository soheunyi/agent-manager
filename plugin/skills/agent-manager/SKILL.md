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

## 3 and 7. Orchestrator only

If you are a workstream's orchestrator, read `orchestrator.md` in this skill's folder now (Codex: `cat ~/.agents/skills/agent-manager/orchestrator.md`). It holds section 3 (dispatch and manage workers) and section 7 (keep the idea map). Other agents do not need it.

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
