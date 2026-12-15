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

## Roles

Every agent has one place. Find yours in section 5.

| Place | Owns | Does | Does not |
|---|---|---|---|
| Main | The user's view of the whole workstream | Discusses ideas and plans with the user, answers questions, brainstorms, watches progress | Implement work that an idea already owns |
| Idea thread | One idea on the map | Discusses and does the work for that idea with the user; asks the coordinator for agent work | Work on other ideas; message other idea threads or workers |
| Coordinator | The idea map and the workers | Routes work to ideas, dispatches and follows workers, records findings, proposes map changes | Do the work itself |
| Worker | One brief from the coordinator | Does the brief, then ends with a summary of what changed and what is not done | Start other agents; write to the map; message the user's threads |
| Subagent | One task from its parent | Returns its result to its parent | Use this skill |

Send work to the place that owns it. If you get a request that another place owns, tell the user in one sentence where it belongs, send it to the coordinator, and continue in your own role. If the user explicitly says to do it here, do it.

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
- If `ME` is empty, do not use sections 3, 4, or the `whoami`/`inbox` calls in `idea.md`; tell the user the Agent Manager cannot identify this agent (they can set the task in the page). Directing a coordinator with `herdr` (in `idea.md`) does not need `ME`.

Use `localhost`, not `127.0.0.1` (sandboxes block bare IPs). In Antigravity (the app or the `agy` CLI), its proxy refuses `localhost:7777` (HTTP 403 or `"Port 7777 not allowed for HTTP"`), so always add `--noproxy localhost` to `curl` calls to `$AM`; the user allows this. In other apps, if a sandbox blocks a call to `$AM` or `herdr` (refused, cannot connect, or HTTP 403), run only that command again outside the sandbox for user approval, and in that approved command you may add `--noproxy localhost` to `$AM` calls. Never use `--noproxy` for other hosts, and do not change proxy variables or try another address. If `curl` still cannot connect, tell the user and do not start the server yourself.

When opening a PR for `soheunyi/agent-manager`, use `python3 <this skill directory>/pr_review.py open [--idea ID] KIND -- <gh pr create flags>` to record the agent opener and its current implementation assignment. KIND is your provider (`claude`, `codex`, or `agy`). See the repository's AGENT_README.md for recovery.

## 2. See the agents of your workstream (read only)

List all agents with pane ID, status, title, and task:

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

### Pausing PR reviews

Only the current coordinator or Main of the unique Agent Manager workstream may run these commands from its own session. Use the installed skill directory and the PR number. The optional --actor must resolve to the same caller. This is a local workflow check using shared credentials.

```sh
SKILL_DIR="${SKILL_DIR:-$HOME/.agents/skills/agent-manager}"
python3 "$SKILL_DIR/pr_review.py" pause NUMBER --reason "Review is on standby"
python3 "$SKILL_DIR/pr_review.py" status --verdicts
python3 "$SKILL_DIR/pr_review.py" resume NUMBER --reason "Ready for review"
```

A pause persists across new commits and worker changes. It stops new review dispatch, publication, fixes and merge handoff for that PR. A worker can still save its review. Resume reconciles published evidence and the next coordinator wake processes eligible work. An uncertain earlier post can delay fixes and merge handoff while the current review proceeds. Follow the coordinator guide before recovering an interrupted claim. Resume never releases a separate review-round hold.

## 5. Read your role guide

Each place has its own guide in this skill folder. Read yours now (Codex: `cat ~/.agents/skills/agent-manager/<file>`):

| You are | How you know | Read |
|---|---|---|
| Main | `[Agent Manager] Context:` says `place=main`, or `whoami` returns `isMain: true` | `main.md`, then `idea.md` |
| Idea thread | `[Agent Manager] Context:` says `place=idea`, or `whoami` returns `agent.place: "idea"` with a non-null idea | `idea.md` |
| Workstream member without a linked idea | The header says `place=member`, or `whoami` returns `agent.place: "idea"` with `idea: null` | `idea.md` for workstream commands |
| Coordinator | Your first prompt says you coordinate a workstream | `coordinator.md` |
| Worker | You are a herdr pane with a brief from the coordinator | `worker.md` |

Use the latest `[Agent Manager] Context:` header for your workstream, place, linked idea (if any), and coordinator pane. If it says `binding=cleared`, discard the earlier context and run `whoami` when you need your current role. Run `whoami` if you have never received a header and need your place.
