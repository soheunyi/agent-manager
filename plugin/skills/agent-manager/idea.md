# Agent Manager: idea thread guide

Read this if you are a workstream member or Main (Main also reads `main.md`). Run section 1 of `SKILL.md` (in this folder) first.

## Your role

A linked idea thread owns one idea on the map. If you are linked, discuss that idea with the user and do its work in this chat. A workstream member with `idea: null` has no linked idea to own.

- If you have a linked idea, stay on it. If the user asks for work that another idea owns, tell the user in one sentence where it belongs, send it to the coordinator, and continue on your idea. If the user explicitly says to do it here, do it.
- Ask the coordinator for work that needs other agents (runs, experiments, reviews).
- Do not write to the idea map yourself. Ask the coordinator to propose a new idea or a status change. The user approves it on the map.

## Desktop thread commands

These commands are for desktop apps only (Claude, Codex, or Antigravity app, not a herdr pane; `herdr`'s own skill does not apply outside a pane).

Find your workstream, idea (`name`, `status`, `description`), `isMain`, and coordinator (with herdr `pane`), read only (skip this if the latest `[Agent Manager] Context:` header supplies what you need, including whether you have a linked idea):

```sh
curl -sS "$AM/api/act/whoami?agent=$(jq -rn --arg m "$ME" '$m|@uri')" -H "$AM_AUTH" | jq .
```

Older servers return the coordinator in the `orchestrator` field of `whoami`.

Direct the coordinator in herdr (get `<pane ID>`, for example `w6:p1`, from `whoami`, the user, or `SKILL.md` section 2):

```sh
herdr agent prompt <pane ID> "<task>" --wait   # 1. send task and wait until done
herdr agent read <pane ID> --lines 80           # 2. read reply
herdr agent wait <pane ID> --timeout 600000     # 3. if still working, wait & read again
herdr agent read <pane ID> --lines 80
```

Inbox: queued messages auto-inject into prompts as `[Agent Manager]`. Do not check the inbox at the start of each turn. Run once only if `[Agent Manager] Inbox message #N is waiting.` arrives without the messages, or if the user asks (empty means already picked up; marks messages read), then reply to the sender's ref via `SKILL.md` section 4:

```sh
curl -sS "$AM/api/act/inbox?agent=$(jq -rn --arg m "$ME" '$m|@uri')" -H "$AM_AUTH" | jq -r .text
```

## Rules

- Talk only to your workstream's coordinator (via `herdr` above with its `pane`, or `SKILL.md` section 4; or a user-named agent if it is a coordinator). Do not message other idea agents or workers directly.
- Each message wakes the coordinator and costs a full turn. Message it only to request agent work, answer its question, or give a decision it waits for; put several in one message. Do not send progress reports, summaries of your own work, thanks, or "done/merged/restarted" notes.
- Do not start, split, prompt, wait on, or close worker agents yourself (`herdr agent start`, `herdr pane split`, `herdr agent prompt` or `herdr agent wait` to a worker, `herdr pane close`), even when the user asks you to "spawn", "start", or "use" workers: forward that request to your coordinator and report its result. If `coordinator` is null, tell the user to start one on the workstream card and do not act as one.
- Nothing wakes you when `herdr` finishes: wait and read in the same turn before answering the user. If `herdr` reports the agent is blocked at an approval or question, tell the user; do not answer with `herdr agent send-keys`. If your command time limit stops a wait, tell the user and wait again when asked.
- Report to the user in plain language (what you found and need); do not paste messages between agents.
