# Advisory Board Step 0: Measurements and Feasibility Checks

> **Retired (2026-12-14):** The Advisory Board feature was removed; this Step 0 measurement note is retained for historical reference (including `agy` CLI measurements cited by `docs/antigravity-wake.md`).

Date: 2026-12-04  
Scope: Research and isolated measurements only for `docs/advisory-board-plan.md` Step 0 (no production server restart, no additional `herdr` workers, no `claude -p` calls, no code edits).

---

## 1. Desktop App Session-ID Opening (`herdr` Claude, Codex, Antigravity)

Installed apps and CLI binaries inspected:
- **Claude**: `/Applications/Claude.app` (`com.anthropic.claudefordesktop`, URL scheme `claude://`), `/Users/soheunyi/Applications/Claude Code URL Handler.app` (`com.anthropic.claude-code-url-handler`, URL scheme `claude-cli://` symlinked to `/Users/soheunyi/.local/bin/claude`), `claude` CLI.
- **Codex**: `/Applications/ChatGPT.app` (`com.openai.codex`, URL schemes `codex://`, `http`, `https`), `codex-cli 0.173.0`.
- **Antigravity**: `/Applications/Antigravity.app` (`com.google.antigravity`, URL scheme `antigravity://`), `agy 1.5.8`.
- **herdr**: `herdr 0.9.5`.

### Comparison by Advisor Kind

| Kind | Targeting (`openTarget` / URL scheme) | Opening Exact `herdr` Session in Desktop App | Safe Read-Only Use |
|---|---|---|---|
| **Claude** (`herdr` `claude`) | `Claude.app` registers `claude://`. `server/open.ts:54-55` uses `claude://code/continue?session=local_<id>` (`CLAUDE_SESSION = /^local_[A-Za-z0-9-]{1,64}$/`). `claude-cli://` routes to the CLI binary, not `Claude.app`. | **Not directly supported from a `herdr` CLI UUID.** `herdr` reports the Claude Code CLI UUID (`herdr.agentSession`). `~/Library/Application Support/Claude/claude-code-sessions/*/*/local_*.json` (`server/sources/claudeApp.ts:21-24`) maps `sessionId` (`local_...`) to `cliSessionId` (UUID), so a `herdr` CLI session has no `local_...` ID unless a `Claude.app` wrapper record exists for it. | **Unsafe to continue in both.** Resuming or continuing the same session in `Claude.app` while `herdr` holds it open risks diverging/overwriting turns. |
| **Codex** (`herdr` `codex`) | `ChatGPT.app` (`com.openai.codex`) registers `codex://`. `server/open.ts:58` uses `codex://threads/<uuid>`. | **UUID targeting is supported; opening the exact herdr chat in the desktop UI was not tested.** Both `Codex Desktop` (`1068` rows) and `codex-tui`/CLI (`29` + `840` rows) share `~/.codex/state_5.sqlite` (`threads` table). However, `server/codexThreads.ts:3-8` documents that `herdr` Codex panes share one app-server daemon whose `herdr` `agent_session` is unreliable; the server must resolve `$CODEX_THREAD_ID` via `~/.codex/session_index.jsonl` and pane title. | The registered URL scheme and shared thread records support testing this route. Exact-chat display and read-only behavior were not observed. Stop the pane before continuing the session from the app. |
| **Antigravity** (`herdr` `agy`) | `Antigravity.app` registers `antigravity://`, which `server/open.ts:61` uses only for project-level `antigravity://open?project=<id>` (no conversation-ID URL scheme). | **Not supported via URL; partial UI automation only for app chats.** `server/open.ts:93-113` and `scripts/open-agy-chat.swift` open conversations by driving macOS Accessibility (`AXUIElement`) to click `/c/<id>` in the Sidebar. Furthermore, `~/.gemini/antigravity/conversation_summaries.db` marks `agy` CLI (`herdr`) rows as `source = 'CORTEX_TRAJECTORY_SOURCE_CLI'` (`28` rows vs `64` app rows with `''`), which `server/sources/agyApp.ts:94` excludes from app chats. | **Unsafe to continue in both.** Even if a conversation appears in the UI, continuing it in both `Antigravity.app` and `herdr` splits turns; stop the `herdr` pane agent before continuing in the desktop app, or open read-only. |

---

## 2. Inner-Thought Headless Call Measurements (`agy -p` and `codex exec`)

Both calls were run in isolated `tempfile.TemporaryDirectory()` directories with a synthetic Skeptic inner-thought prompt asking for JSON `{"thought": string, "urge": integer 1..5}`. `claude -p` was **not** run to preserve Claude budget.

| Provider / Binary | Model & Flags | Exit | Wall Latency | Token Accounting | Monetary Cost | Output Validity |
|---|---|---|---|---|---|---|
| **Antigravity** (`agy 1.5.8`) | `--model gemini-4-hydrogen-low -p <prompt> --output-format json --disable-slash-commands --settings "{}"` | `0` | `5.20s` (reported `duration_seconds`: `3.343s`) | `input_tokens`: `20,415`, `output_tokens`: `346` (`thinking_tokens`: `286`), `cache_read_tokens`: `0`, `total_tokens`: `20,761` | **Unknown** (subscription quota; CLI emits no USD cost) | **Valid JSON**: `{"thought": "...", "urge": 4}` |
| **Codex** (`codex-cli 0.173.0`) | `codex exec --ephemeral --skip-git-repo-check --ignore-user-config -s read-only --json --output-schema <schema.json> -C <tmpdir> <prompt>` (built-in default model; `--ignore-user-config` skips `~/.codex/config.toml`) | `0` | `10.875s` | `input_tokens`: `22,370`, `cached_input_tokens`: `0`, `cache_write_input_tokens`: `0`, `output_tokens`: `104` (`reasoning_output_tokens`: `34`) | **Unknown** (subscription quota; CLI emits no USD cost) | **Valid JSON**: `{"thought": "...", "urge": 5}` |

Observed notes:
- `agy -p` still sends ~`20.4k` input tokens even with `--disable-slash-commands --settings "{}"`.
- `codex exec` spent extra wall time (`10.875s`) retrying `wss://chatgpt.com/backend-api/codex/responses` 5 times (`403 Forbidden`) before falling back to HTTPS transport.

---

## 3. 10-Turn `board reply` Reliability by Advisor Kind

### Production `herdr` + `agent_manager` `board reply` Posts
- **Claude**: `0 / 10` tested.
- **Codex**: `0 / 10` tested.
- **Antigravity (`agy`)**: `0 / 10` tested.
- **Blockers**:
  1. The `board reply` endpoint/CLI is not implemented yet (`rg -n "board" server/ shared/ plugin/` returns 0 matches; `docs/advisory-board-plan.md` is a draft).
  2. Step 0 constraints forbid restarting the Agent Manager server or starting additional `herdr` workers, and require preserving Claude budget (`0 / 10` for Claude in both real and simulated runs).

### Isolated CLI Harness (Simulated `board` Shim in `/tmp`)
Each turn ran in a fresh temp directory with an executable `board` shim on `PATH` recording `board reply "..."` invocations to `posts.jsonl`. Prompt instructed each advisor role to answer in 1 sentence via `board reply "..."`.

| Advisor Kind | Model / Invocation | Turns | Exited `0` | Called `board` | Single-line `reply` (`ok`) | Latency (min / mean / max) | Notes |
|---|---|---|---|---|---|---|---|
| **Antigravity (`agy`)** | `agy -p ... --model gemini-4-hydrogen-medium --output-format json --disable-slash-commands --dangerously-skip-permissions --settings "{}"` | `10` | `10 / 10` | `10 / 10` | `8 / 10` | `6.47s` / `9.90s` / `13.92s` | Turns 5 and 7 produced `post_count: 2` in `posts.jsonl` (either double-posted or included a newline). |
| **Codex (`codex`)** | `codex exec --ephemeral --skip-git-repo-check --ignore-user-config -s workspace-write --json -C <tmpdir> ...` | `10` | `10 / 10` | `10 / 10` | `10 / 10` | `13.01s` / `15.83s` / `18.37s` | Every turn invoked `board reply` once cleanly. |
| **Claude (`claude`)** | — | `0` | `0 / 0` | `0 / 0` | `0 / 0` | — | **Untested (`10 / 10` remaining)**: skipped to preserve Claude budget (`no claude -p`). |

### Implications for Implementation
- Because `agy` produced `post_count: 2` on `2 / 10` turns in the simulated harness, the server's `board reply` handler should enforce one post per open seat request (idempotent or reject/ignore duplicates after the first accepted reply).
