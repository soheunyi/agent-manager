---
name: agent-manager
description: Report your current task to the local Agent Manager, send a message to another agent through herdr, label a herdr worker you started, or hand off a worker to another agent. Use when you start or switch work, when you start a worker in a herdr pane, or when the user tells you to give a worker to another agent. Not for Claude Task subagents.
---

# Agent Manager

The Agent Manager is a local web page (http://127.0.0.1:7777) that shows the user's coding agents grouped by workstream. It shows a "reports to" tree and one task line per agent. Use the commands below to keep the page correct.

Rules:

- Use only the commands in this file. Do not call other Agent Manager URLs.
- Do not show the token to the user. Do not write the token to a file.
- If a command returns an error, tell the user the error text. Do not try again more than one time.
- A Claude Task subagent must not use this skill. It has the same environment as its parent, so it would act as its parent.

## 1. Set the variables

Run this block one time in each shell before the other commands:

```sh
AM="http://127.0.0.1:${AM_PORT:-7777}"
AM_AUTH="Authorization: Bearer $(cat ~/.config/agent-manager/token)"
if [ -n "$HERDR_PANE_ID" ]; then ME="$HERDR_PANE_ID"
elif [ -n "$CLAUDE_CODE_HOST_SESSION_ID" ]; then ME="claude-app:$CLAUDE_CODE_HOST_SESSION_ID"
elif [ -n "$CODEX_THREAD_ID" ]; then ME="codex-app:$CODEX_THREAD_ID"
else ME=""; fi
echo "me: ${ME:-unknown}"
```

`ME` is your own name for the Agent Manager:

- In a herdr pane: your herdr pane ID.
- In the Claude desktop app: `claude-app:<session id>`.
- In the Codex desktop app: `codex-app:<thread id>`.

If `ME` is empty (for example in the Antigravity app), stop. Tell the user that the Agent Manager cannot identify this agent and that they can set the task in the page.

If `curl` cannot connect, the Agent Manager is not running or your sandbox blocks local network access. Tell the user. Do not start the server yourself.

## 2. Report your current task

Do this when you start a task and when you switch to a different task. Write one line of 300 characters or fewer. Write what you work on, not your status.

```sh
curl -sS -X POST "$AM/api/act/task" -H "$AM_AUTH" -H "Content-Type: application/json" \
  -d "$(jq -n --arg a "$ME" --arg t "Prove the bound in lemma 3" '{agent:$a, task:$t}')"
```

To clear your task, send an empty string as the task.

## 3. Label a herdr worker that you started

Do this immediately after you start an agent in a new herdr pane. Without the label, the worker shows in "Not linked" and not under you.

```sh
herdr pane report-metadata <worker pane ID> --source agent-manager --clear-token am_id \
  --token am_role=executor --token am_parent="$ME"
```

`--clear-token am_id` removes a label that an earlier agent in the same pane left. Without it, the Agent Manager ignores your labels on a reused pane.

- Use `am_role=reviewer` for a reviewer and `am_role=orchestrator` for a worker that starts its own workers.
- Do not change the labels of a pane that you did not start.

## 4. Send a message to another agent

The recipient must run in a herdr pane. Messages to an agent in the Claude, Codex or Antigravity app fail in this version. `<to>` is the recipient's herdr pane ID (for example `w1:p3`), its snapshot key, or its manager ID.

```sh
curl -sS -X POST "$AM/api/act/send" -H "$AM_AUTH" -H "Content-Type: application/json" \
  -d "$(jq -n --arg f "$ME" --arg to "<to>" --arg t "The tests in test/parser pass. Review the diff." '{from:$f, to:$to, text:$t}')"
```

The result has an `outcome` field:

- `submitted`: herdr typed the message into the recipient's pane.
- `error`: the message was not delivered. The `error` field gives the cause. Tell the user. Do not send it again by a different route.

## 5. Hand off a worker to another agent

Do this only when the user tells you to give one of your workers to another agent. You must be the worker's current parent.

```sh
curl -sS -X POST "$AM/api/act/handoff" -H "$AM_AUTH" -H "Content-Type: application/json" \
  -d "$(jq -n --arg a "$ME" --arg w "<worker>" --arg to "<new parent>" --arg n "It owns the plotting code now." '{actor:$a, worker:$w, to:$to, note:$n}')"
```

The Agent Manager sends one message to the new parent through herdr. The result has an `outcome` field:

- `applied`: the message was delivered and the worker now reports to the new parent.
- `delivery_failed`: the message was not delivered. The worker stays with you. Tell the user the `error` text. The user can move the worker in the page.
- `rejected`: you are not the worker's current parent, or the change would make a loop. Nothing changed.

The new parent must run in a herdr pane. A handoff to an agent in the Claude, Codex or Antigravity app fails with `delivery_failed` in this version.
