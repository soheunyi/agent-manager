---
name: agent-manager
description: Track tasks and messages in Agent Manager, find your idea and coordinator, direct Herdr agents, or manage a workstream. Use on startup, task switches, inbox notices and worker coordination in Codex, Claude or Antigravity. Excludes Claude Task subagents.
---

# Agent Manager

Use only commands in this skill and the guide for your role (§5). Keep the token out of output and files. Report command errors to the user and retry at most once, subject to the delivery rules below. Subagents report to their parent and must not use this skill.

Before routing work, check the latest context header for `dispatch=server` or `dispatch=coordinator`. If absent or uncertain, read `whoami` in idea.md. Its `workerRouting` is specific to this workstream. A missing pane (`coord=none`) or stopped coordinator alone says nothing about the mode. If older servers omit routing and the mode is unknown, report the gap and leave the coordinator alone.

If the server reports `dispatch=server` or the user or Main confirms an explicitly enabled workstream for the local server trial, leave its coordinator idle until Main or the user confirms the single writer has transferred back. Only enrolled Codex Desktop, Claude Desktop Code or Antigravity Desktop Ideas may use the verified direct worker procedure in `idea.md`. Other chats must tell the user that direct dispatch is unavailable. Route other roles’ work through the coordinator only outside the trial. Tell the user where it belongs in one sentence and continue your role unless the user explicitly requests the work here.

On an active Agent Manager server workstream, the server handles eligible ready PRs. Keep review-only changes in draft. Protected approvals belong in the originating Idea chat. See the review section of `idea.md`. Leave Main asleep for ordinary merges.

When the user mentions leaving with work in progress or closing the laptop, use the companion `relay` skill for a read-only preview. Transfer only the task they ask to continue. A status question, travel mention or disconnect alone authorizes no move.

## 1. Set the variables

Run once per shell.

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

- Codex always uses `codex-thread:<thread id>`. `HERDR_PANE_ID` can point to another agent. If a reply requests a pane ID, use the one from your first prompt as `ME`.
- Empty `ME` means skip §§3–4 and the `whoami` and `inbox` calls. Tell the user Agent Manager cannot identify you and they can set the task on the page. Herdr coordinator commands in `idea.md` still work.
- Use `localhost`. Antigravity app and CLI must add `--noproxy localhost` to Agent Manager curl calls. If another app blocks localhost or Herdr, request approval to retry only the blocked command outside the sandbox. For that approved retry you may also use `--noproxy localhost`. Never bypass other hosts or change proxy variables. If curl still fails, tell the user and leave the server alone.

For PRs in `soheunyi/agent-manager`, record the opener and assignment with `python3 <this skill directory>/pr_review.py open [--idea ID] KIND -- <gh pr create flags>`. KIND is your provider (`claude`, `codex`, `agy`). See `AGENT_README.md` for recovery.

## 2. See the agents of your workstream (read only)

```sh
curl -sS "$AM/api/snapshot" -H "$AM_AUTH" | jq -r '.agents[] | [(.herdr.paneId // .stopped.paneId // .key), .status, .title, (.task.text // "")] | @tsv'
```

## 3. Report your current task

Describe the work in one line (≤300 characters). Avoid status or step updates. Main and idea threads set it on a new goal or topic. Workers set it once per brief. Coordinators set the workstream’s current focus and update it only when that focus changes. Never copy a worker’s task. Correct a wrong task immediately. Send `""` when finished with no next task.

```sh
curl -sS -X POST "$AM/api/act/task" -H "$AM_AUTH" -H "Content-Type: application/json" \
  -d "$(jq -n --arg a "$ME" --arg t "Prove the bound in lemma 3" '{agent:$a, task:$t}')"
```

## 4. Send a message to another agent

Follow role restrictions. Use the recipient’s Herdr pane ID, snapshot key or manager ID for `<to>`.

```sh
curl -sS -X POST "$AM/api/act/send" -H "$AM_AUTH" -H "Content-Type: application/json" \
  -d "$(jq -n --arg f "$ME" --arg to "<to>" --arg t "The tests in test/parser pass. Review the diff." '{from:$f, to:$to, text:$t}')"
```

- `submitted` means Herdr typed the message into the pane.
- `queued` means the desktop inbox holds it, even if a notice is unconfirmed. Never resend.
- `error` means delivery failed. Report the error to the user. Do not retry by another route.

Only the current coordinator or Main of the unique Agent Manager workstream can [pause or resume PR reviews](review-pause.md) from its own session. A pause persists across heads and worker changes. Resume never releases a separate round hold.

## 5. Read your role guide

Use the latest `[Agent Manager] Context:` header for workstream, place, idea and coordinator pane. After `binding=cleared`, discard the old context. With no valid header, use `whoami` in `idea.md` when you need your role.

Read the indicated files in this skill folder. In Codex use `cat ~/.agents/skills/agent-manager/<file>`.

| Signal | Role and limits | Guide |
|---|---|---|
| `place=main` or `isMain: true` | Main discusses plans and monitors the workstream. Leave owned implementation to the idea. During the trial, keep the coordinator idle. | `main.md`, then `idea.md` |
| `place=idea` or `agent.place: "idea"` with an idea | Work only on your linked idea. Use verified direct requests only when explicitly enrolled. Contact the coordinator for agent work only outside the local server trial. If unenrolled during the trial, tell the user direct dispatch is unavailable. Never prompt workers yourself. | `idea.md` |
| `place=member` or `agent.place: "idea"` with `idea: null` | Member without an idea. During the trial, leave the coordinator idle and tell the user direct dispatch is unavailable. Otherwise use workstream commands. | `idea.md` |
| First prompt assigns coordination | During the trial, remain registered and idle. Otherwise route work, dispatch and follow workers, record findings and propose map edits. Leave execution to the owners. | `coordinator.md` |
| Herdr pane with a coordinator brief | During the trial, leave the coordinator idle. Do only the assigned brief and summarize results. Never start agents, edit the map or message user threads. | `worker.md` |
