---
name: agent-manager
description: Report your current task to the local Agent Manager, send messages between agents, direct a herdr coordinator from a desktop app (Claude, Codex, Antigravity), manage a workstream's idea map and workers as coordinator, or check your idea and coordinator. Use when starting or switching work, managing herdr workers, or directing or waiting for a herdr agent. Not for Claude Task subagents.
---

# Agent Manager

Keep the local Agent Manager (`http://localhost:7777`) updated with your task and messages.

Rules:

- Use only commands in this skill; do not call other Agent Manager URLs.
- Do not show the token to the user or write it to a file.
- If a command returns an error, tell the user the error text and retry at most once.
- A Claude Task subagent must not use this skill (it shares its parent's environment).

## 1. Set the variables

Run once per shell before other commands:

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

- Codex (herdr or desktop app): keep `codex-thread:<thread id>`; never use `$HERDR_PANE_ID` (it can name another agent's pane). If a reply says to use your pane ID, set `ME` to the herdr pane ID from your first prompt.
- If `ME` is empty, do not use sections 3, 4, or the `whoami`/`inbox` calls in section 5; tell the user the Agent Manager cannot identify this agent (they can set the task in the page). Directing a coordinator with `herdr` in section 5 does not need `ME`.

Use `localhost`, not `127.0.0.1` (sandboxes block bare IPs). In Antigravity (the app or the `agy` CLI), its proxy refuses `localhost:7777` (HTTP 403 or `"Port 7777 not allowed for HTTP"`), so always add `--noproxy localhost` to `curl` calls to `$AM`; the user allows this. In other apps, if a sandbox blocks a call to `$AM` or `herdr` (refused, cannot connect, or HTTP 403), run only that command again outside the sandbox for user approval, and in that approved command you may add `--noproxy localhost` to `$AM` calls. Never use `--noproxy` for other hosts, and do not change proxy variables or try another address. If `curl` still cannot connect, tell the user and do not start the server yourself.

## 2. See the agents of your workstream (read only)

Each agent has a place (Main, idea thread, coordinator, worker, or subagent). List all agents with pane ID, status, title, and task:

```sh
curl -sS "$AM/api/snapshot" -H "$AM_AUTH" | jq -r '.agents[] | [(.herdr.paneId // .stopped.paneId // .key), .status, .title, (.task.text // "")] | @tsv'
```

## 3. Report your current task

One line, <=300 chars, saying what you work on (not status, not each step). When to set it:

- Main or idea thread: when the user gives this chat a new goal or switches topic.
- Coordinator: the workstream's current focus; change it only when the focus changes. Never copy a worker's task.
- Worker: once per new brief, as a one-line summary of it.
- Everyone: when you finish and have no next task, send `""` to clear it. If the page shows a task that is not yours, set your real one at once.

```sh
curl -sS -X POST "$AM/api/act/task" -H "$AM_AUTH" -H "Content-Type: application/json" \
  -d "$(jq -n --arg a "$ME" --arg t "Prove the bound in lemma 3" '{agent:$a, task:$t}')"
```

## 4. Send a message to another agent

`<to>` is the recipient's herdr pane ID (for example `w1:p3`), snapshot key, or manager ID (in herdr or Claude, Codex, or Antigravity app):

```sh
curl -sS -X POST "$AM/api/act/send" -H "$AM_AUTH" -H "Content-Type: application/json" \
  -d "$(jq -n --arg f "$ME" --arg to "<to>" --arg t "The tests in test/parser pass. Review the diff." '{from:$f, to:$to, text:$t}')"
```

Result `outcome`:

- `submitted`: herdr typed the message into the recipient's pane.
- `queued`: stored for desktop pickup. Send only once: even if `codexNotice` or `claudeNotice` is `unconfirmed`, the inbox holds the message.
- `error`: not delivered; tell the user the `error` cause and do not send again by a different route.

## 5. Desktop threads (Main, idea threads, and directing a coordinator)

Desktop apps only (Claude, Codex, or Antigravity app, not a herdr pane; `herdr`'s own skill does not apply outside a pane).

Find your workstream, idea (`name`, `status`, `description`), `isMain`, and coordinator (with herdr `pane`), read only:

```sh
curl -sS "$AM/api/act/whoami?agent=$(jq -rn --arg m "$ME" '$m|@uri')" -H "$AM_AUTH" | jq .
```

Older servers return the coordinator in the `orchestrator` field of `whoami`.

Direct the coordinator in herdr (get `<pane ID>`, for example `w6:p1`, from `whoami`, the user, or section 2):

```sh
herdr agent prompt <pane ID> "<task>" --wait   # 1. send task and wait until done
herdr agent read <pane ID> --lines 80           # 2. read reply
herdr agent wait <pane ID> --timeout 600000     # 3. if still working, wait & read again
herdr agent read <pane ID> --lines 80
```

Inbox: queued messages auto-inject into prompts as `[Agent Manager]`. Do not check the inbox at the start of each turn. Run once only if `[Agent Manager] Inbox message #N is waiting.` arrives without the messages, or if the user asks (empty means already picked up; marks messages read), then reply to the sender's ref via section 4:

```sh
curl -sS "$AM/api/act/inbox?agent=$(jq -rn --arg m "$ME" '$m|@uri')" -H "$AM_AUTH" | jq -r .text
```

Rules:

- Talk only to your workstream's coordinator (via `herdr` above with its `pane`, or section 4; or a user-named agent if it is a coordinator). Do not message other idea agents or workers directly.
- Each message wakes the coordinator and costs a full turn. Message it only to request agent work, answer its question, or give a decision it waits for; put several in one message. Do not send progress reports, summaries of your own work, thanks, or "done/merged/restarted" notes.
- Ask the coordinator for work that needs agents (runs, experiments, reviews). Do not start, split, prompt, wait on, or close worker agents yourself (`herdr agent start`, `herdr pane split`, `herdr agent prompt` or `herdr agent wait` to a worker, `herdr pane close`), even when the user asks you to "spawn", "start", or "use" workers: forward that request to your coordinator and report its result. If `coordinator` is null, tell the user to start one on the workstream card and do not act as one.
- Nothing wakes you when `herdr` finishes: wait and read in the same turn before answering the user. If `herdr` reports the agent is blocked at an approval or question, tell the user; do not answer with `herdr agent send-keys`. If your command time limit stops a wait, tell the user and wait again when asked.
- Report to the user in plain language (what you found and need); do not paste messages between agents.
- Do not write to the idea map yourself; ask the coordinator to propose a new idea or status change (the user approves it on the map).

## 6. Coordinator only

Coordinators only: read `coordinator.md` in this skill folder now (Codex: `cat ~/.agents/skills/agent-manager/coordinator.md`) for worker dispatch and the idea map. Other agents do not need it.
