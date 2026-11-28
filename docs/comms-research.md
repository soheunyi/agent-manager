# UI agent <-> herdr communication: research

Date: 2026-11-28. Versions on this Mac: herdr 0.9.5, Claude Code 2.1.332 (Claude app), ChatGPT app 26.1120 with codex-cli 0.171.0, Antigravity app 2.36.0 with `agy` CLI 1.5.8.

Labels: **verified** = tested on this Mac. **documented** = vendor docs say so, not tested here. **unconfirmed** = not known.

## 1. Summary

- Sending work from a UI agent to herdr is easy in all three apps. Each app agent can run the `herdr` CLI in its shell tool, and each app is an MCP client.
- Getting a result back into a UI agent is the hard direction. Only the Claude app can be woken from outside while it is idle.
- Codex app and Antigravity app can only get results inside a turn that is still running (a blocking tool call). Codex also has a Stop hook that may extend a turn.
- Decision (2026-11-28): do not pick a main UI host yet. Try all three. Codex and Antigravity get results in the same turn (blocking wait), and all three get a mailbox plus prompt-hook fallback for results that arrive while they are idle. See PLAN.md 4.7.

## 2. Send direction (UI agent -> herdr)

| Mechanism | Claude app | Codex app | Antigravity app |
|---|---|---|---|
| Shell tool runs `herdr agent prompt` / `am send` | verified (herdr CLI works from this app session) | documented (app shell tool) | documented (app terminal tool) |
| MCP server `am-mcp` with send/read/wait tools | documented | documented (`[mcp_servers]` in `~/.codex/config.toml` run inside the app) | documented (`~/.gemini/config/mcp_config.json`) |

The herdr CLI talks to `~/.config/herdr/herdr.sock`. It does not need `HERDR_ENV`. The herdr skill tells agents not to control herdr from outside a herdr pane. That is a safety rule for the skill, not a technical limit. The manager's own skill must replace it for UI agents.

## 3. Return direction (herdr -> UI agent)

### 3.1 Claude app

1. Background wait. The UI agent runs `herdr agent wait <orchestrator>` (or `herdr pane wait-output`) as a background command. When the command exits, the app starts a new turn.
   - verified: sent a task to a herdr pane at 16:47:14, the idle session woke at 16:47:41 with the result.
   - Gotcha (verified): `pane wait-output` also searches text that is already on screen, including the echoed command line. A marker that appears in the command matches at once. Use `agent wait` for agents, or a marker that only the output can contain.
   - Local desktop sessions have no background-command time limit (documented).
2. Cross-session messaging. Each Claude Code session on this Mac can message other local sessions (SendMessage), and can ask for one notice when another session goes idle (`notify_when_idle`).
   - verified: this Claude app session lists the two Claude agents that run in herdr panes as peer sessions.
   - So when the orchestrator is a Claude Code agent, it can send its result straight to the UI session. An idle receiver starts a new turn on delivery (documented).
   - The receiver must set `crossSessionInbound` to `accept`. Otherwise messages are held, and the Claude app cannot show the approval dialog, so held messages expire after 5 min (documented).
   - Each session also has a local socket (`CLAUDE_CODE_MESSAGING_SOCKET`, token in `CLAUDE_CODE_MESSAGING_TOKEN`). A non-Claude process could post to it, but the message format is not documented (unconfirmed).
3. `asyncRewake` hook. A command hook with `"asyncRewake": true` runs in the background and wakes Claude when it exits with code 2. Its output becomes a reminder. It could run `herdr agent wait` (documented, not tested).
4. Not usable: channels (custom push MCP servers need CLI startup flags; Claude app support is not documented), `claude://` links (no documented prompt parameter), `claude -p --resume` on an open session (two writers on one transcript), agent-team mailbox files (undocumented to write from outside).

### 3.2 Codex app

- The ChatGPT app starts its own private `codex app-server` and talks to it over stdio. The shared daemon at `~/.codex/app-server-control/app-server-control.sock` serves only terminal `codex` sessions (verified with the process tree and lsof). So `turn/start` / `turn/steer` from outside does not reach an app thread.
- Workable routes:
  1. Blocking MCP tool. `am-mcp` has a `wait_result` tool that returns when the herdr agent settles. The turn stays busy while it waits, and the tool-call timeout applies.
  2. Stop hook. A Codex Stop hook that returns `decision: "block"` makes Codex continue, and its `reason` becomes the next prompt (documented). The hook can wait for a mailbox entry and then block with the herdr result. Not tested in the app. Hooks must be trusted first, and the hook timeout applies.
- Open action: `codex://threads/<id>` opens one thread in the app (reported by a third-party bridge, not tested).
- Listing app threads: rollout files in `~/.codex/sessions` (format private, unconfirmed whether app threads are there).

### 3.3 Antigravity app

- The app and the `agy` CLI keep separate stores: `~/.gemini/antigravity/conversations` (app) and `~/.gemini/antigravity-cli/conversations` (CLI). The CLI does not reach app conversations.
- Workable route: blocking MCP tool (as for Codex).
- Hooks exist (`~/.gemini/config/hooks.json` already has a herdr `PreInvocation` hook; the app binary names `Stop`, `PostInvocation` and others). Whether a hook can continue or wake the agent is unconfirmed.
- The app's local language server API and the `antigravity://` scheme are undocumented. Do not depend on them.
- Alternative: run Antigravity as `agy` in a herdr pane (herdr kind `agy`). Two-way control, but no app UI. herdr notes that `agy` can show idle while background tasks still run.

## 4. Design consequences

Superseded on 2026-11-28 by the reuse-first plan (PLAN.md sections 2 and 4.7): no `am` CLI and no `am-mcp` server. UI agents use the `herdr` CLI in their shell tool, and Codex and Antigravity wait with a blocking `herdr agent wait`. The list below is kept as the original analysis.

1. Build one MCP server, `am-mcp`, used by all three apps: `send`, `read`, `status`, `wait_result`. All sends go through it, so the manager logs them.
2. Claude app UI agent: send with `am-mcp` or `am send`, receive by background wait or cross-session messaging.
3. Codex and Antigravity app UI agents: send and `wait_result` in the same turn. For Codex, add a Stop-hook mailbox later if tests pass.
4. The orchestrator in herdr should be a Claude Code agent when the UI agent is in the Claude app, so it can reply with SendMessage. Any kind works when the UI agent uses background wait.

## 5. Tests still to run

- Claude: `agent prompt` + background `agent wait` with a real agent (only a shell pane was tested).
- Claude: SendMessage from a herdr Claude agent to the Claude app session, with `crossSessionInbound: accept`.
- Claude: `asyncRewake` hook in the Claude app.
- Codex: Stop hook with `decision: "block"` in the ChatGPT app.
- Codex: `codex://threads/<id>` deep link.
- Antigravity: whether any hook can continue a turn in the app.
- All three: whether a prompt-submit hook (Claude and Codex `UserPromptSubmit`, Antigravity `PreInvocation`) can add mailbox results to the next user message.

## 6. Sources

- Claude Code: https://code.claude.com/docs/en/cross-session-messaging.md, https://code.claude.com/docs/en/hooks.md, https://code.claude.com/docs/en/tools-reference.md, https://code.claude.com/docs/en/channels.md, https://code.claude.com/docs/en/remote-control.md, https://code.claude.com/docs/en/deep-links.md
- Codex: https://learn.chatgpt.com/docs/app-server.md, https://learn.chatgpt.com/docs/hooks.md
- Antigravity: https://www.antigravity.google/docs/cli/mcp
- Generated Codex app-server schema: `codex app-server generate-json-schema`, `codex app-server generate-ts`
