# Antigravity Desktop Automatic Wake Investigation

Date: 2026-12-04  
Status: **CLOSED — User decision recorded (`2026-12-04`). Reliable background wake is infeasible today; keep desktop pickup hook/inbox-based and run work requiring reliable wake in `agy` herdr panes.**

## Installed Versions & Environment

- **Antigravity Desktop App**: `/Applications/Antigravity.app` (`com.google.antigravity`), `CFBundleShortVersionString = 2.38.0`, `CFBundleVersion = 2.38.0`
- **Antigravity CLI**: `/opt/homebrew/bin/agy`, version `1.5.8`
- **macOS Accessibility**: `AXIsProcessTrusted() == true` in the current terminal environment

## Prior Evidence in This Repo

- [`docs/comms-research.md`](comms-research.md): Noted separate stores (`~/.gemini/antigravity/conversations` vs `~/.gemini/antigravity-cli/conversations`), undocumented local language-server and `antigravity://` scheme, and `PreInvocation` hook (`~/.gemini/config/hooks.json`).
- [`docs/advisory-board-step0.md`](advisory-board-step0.md): Recorded `agy 1.5.8`, `antigravity://open?project=<id>` project-only URL usage, and noted that continuing the same conversation in both `herdr` (`agy`) and `Antigravity.app` is unsafe if turns split.
- [`server/sources/agyApp.ts`](../server/sources/agyApp.ts): Reads `~/.gemini/antigravity/conversation_summaries.db` with `mode=ro&immutable=1`, explicitly filtering `where source != 'CORTEX_TRAJECTORY_SOURCE_CLI' and killed = 0`.
- [`server/open.ts`](../server/open.ts) & [`scripts/open-agy-chat.swift`](../scripts/open-agy-chat.swift): Opens desktop chats via `open -a Antigravity` + Swift `AXUIElement` (`AXManualAccessibility = true`), verifying `AXWebArea` URL `/c/<id>` or pressing the matching `/c/<id>` `AXLink` in `Sidebar` (with `antigravity://open?project=<id>` as project-level fallback).
- [`server/desktopNotice.ts`](../server/desktopNotice.ts): Implements automatic wake/notice for Codex (`codex queue --thread <id> --message ...`) and Claude (`messagingSocketPath` Unix socket + `confirmClaudeNotice`), with no Antigravity wake path.

---

## (1) CLI vs. Desktop Storage Comparison (Read-Only Metadata)

Inspected `~/.gemini/antigravity` (desktop) and `~/.gemini/antigravity-cli` (CLI) using read-only SQLite queries (`?mode=ro&immutable=1`) and directory/inode metadata without reading unrelated chat content.

| Dimension | Desktop (`~/.gemini/antigravity`) | CLI (`~/.gemini/antigravity-cli`) | Overlap / Notes |
|---|---|---|---|
| `conversation_summaries.db` inode | `57978644` | `37630641` | Two separate SQLite files, identical 21-column schema. |
| Summary row counts (`conversation_summaries`) | `108` total (`64` with `source = ''`, `44` with `source = 'CORTEX_TRAJECTORY_SOURCE_CLI'`) | `108` total (all `108` with `source = ''`) | `108 / 108` `conversation_id` overlap before probe. |
| `app_data_dir` column values | All `108` rows say `'antigravity'` | `64` say `'antigravity'`, `44` say `'antigravity-cli'` | Metadata is mirrored/shared across the two summary DBs. |
| `conversations/` (writable trajectories) | `64` files | `46` files (`.db` SQLite files for recent CLI sessions) | **`0` overlap** in file IDs. |
| `brain/` (artifact directories) | `64` directories | `44` directories | **`0` overlap** in directory IDs. |

**Finding — Shared metadata vs. separate writable trajectories:**  
Both `conversation_summaries.db` files contain mirrored summary metadata (`108` matching IDs), but the actual writable trajectory stores (`conversations/`) and artifact directories (`brain/`) are **strictly disjoint (`0` overlap)**.

---

## (2) Throwaway CLI Probe (`agy -p`)

Ran a fresh throwaway CLI turn in a temporary directory (`/tmp/agy-wake-probe-goZXpG`):

```sh
agy -p "Reply with only this exact token and nothing else: WAKE_PROBE_20261204_CLI" \
  --model gemini-4-hydrogen-low --output-format json --disable-slash-commands --settings "{}"
```

- **Exit code**: `0`
- **Returned JSON**: `conversation_id = "4a64c5e3-10f0-4fa3-980a-fcf8d7ab28bb"`, `status = "SUCCESS"`, `num_turns = 1`, `duration_seconds = 1.835`.
- **CLI store (`~/.gemini/antigravity-cli`)**:
  - `conversation_summaries.db`: row present (`step_count = 2`, `status = 'CASCADE_RUN_STATUS_IDLE'`, `source = ''`, `app_data_dir = 'antigravity-cli'`, `workspace_uris = '["file:///tmp/agy-wake-probe-goZXpG"]'`).
  - `conversations/4a64c5e3-10f0-4fa3-980a-fcf8d7ab28bb.db`: **present**.
  - `brain/4a64c5e3-10f0-4fa3-980a-fcf8d7ab28bb`: **present**.
- **Desktop store (`~/.gemini/antigravity`)**:
  - `conversation_summaries.db`: **no row (`null`)** immediately after CLI exit.
  - `conversations/` and `brain/`: **not present**.
- **Desktop UI visibility (read-only AX scan)**:
  - Scanned `2,500` AX elements across `2` `AXWebArea`s and `127` `AXLink`s in `com.google.antigravity`: **`foundId=false`, `foundMarker=false`**.
  - Conclusion: A fresh `agy -p` conversation writes to `~/.gemini/antigravity-cli` and does **not** appear in the desktop UI.

---

## (3) Designated Disposable Desktop Chat Tests (`5a024edc-bdf8-48cf-84bd-5a831be0b26d`)

Target authorized by Main: `5a024edc-bdf8-48cf-84bd-5a831be0b26d` (`title: "AM Wake Test Disposable"`, created `2026-12-04 20:20:34Z`, `step_count = 2`, `status = CASCADE_RUN_STATUS_IDLE`, `source = ""`, `app_data_dir = "antigravity"`).

### Baseline Store State (Before Tests)
- **Desktop (`~/.gemini/antigravity`)**:
  - `conversation_summaries.db`: row present (`step_count = 2`, `last_modified_time = 2026-12-04 20:20:37.95496+00:00`).
  - `conversations/5a024edc-bdf8-48cf-84bd-5a831be0b26d.db`: `622,592` bytes, `mtime = 2026-12-04T20:21:07.976Z`.
  - `brain/5a024edc-bdf8-48cf-84bd-5a831be0b26d`: present.
- **CLI (`~/.gemini/antigravity-cli`)**:
  - `conversation_summaries.db`: no row (`null`).
  - `conversations/` and `brain/`: not present.

### (a) `agy --conversation 5a024edc-bdf8-48cf-84bd-5a831be0b26d -p`
Ran in temporary cwd `/tmp/agy-wake-probe2-L7btTW`:

```sh
agy --conversation 5a024edc-bdf8-48cf-84bd-5a831be0b26d \
  -p "Reply with only this exact token and nothing else: WAKE_PROBE_20261204_RESUME_A" \
  --model gemini-4-hydrogen-low --output-format json --disable-slash-commands --settings "{}"
```

- **Exit code**: `1`
- **Returned JSON**: `status = "ERROR"`, `num_turns = 0`, `response = ""`, `error = "failed to send message: not_found: trajectory not found: 5a024edc-bdf8-48cf-84bd-5a831be0b26d: not found"`.
- **Store impact**:
  - `~/.gemini/antigravity` (`conversation_summaries.db` `step_count = 2`, `last_modified_time = 2026-12-04 20:20:37.95496+00:00`; `conversations/5a024edc-bdf8-48cf-84bd-5a831be0b26d.db` `622,592` bytes, `mtime = 2026-12-04T20:21:07.976Z`): **unchanged**.
  - `~/.gemini/antigravity-cli`: **unchanged** (`dbRow = null`, no trajectory/brain created).
- **Conclusion**: `agy --conversation <id> -p` **cannot** target or wake an Antigravity desktop-owned conversation; it resolves trajectories strictly against `~/.gemini/antigravity-cli/conversations/`.

### (b) Background macOS Accessibility (`AXUIElement`) Probe (`16:15–16:16` local)
- **Probe scripts**: `/tmp/ax-wake-probe.swift` and `/tmp/ax-wake-probe2.swift` (kept outside the repository; reuse `scripts/open-agy-chat.swift` `/c/<id>` sidebar selection logic without `open`, activation, raising, or `CGEvent`, while monitoring `NSWorkspace.didActivateApplicationNotification`).

#### Case (2): Background Sidebar Selection (`select`) — **SUCCEEDED without focus change**
- **Before (`16:15:38` local)**:
  - Foreground app: `com.anthropic.claudefordesktop` (`pid=187`).
  - Window: `minimized=false`, `isHidden=false`, selected route `/c/28fef6ce-2208-47d7-aff9-a8552474d225`.
- **Action**: `AXUIElementPerformAction(link, kAXPressAction)` on `/c/5a024edc-bdf8-48cf-84bd-5a831be0b26d` sidebar `AXLink`.
- **After**:
  - `pressErr = 0`, `activations = []` (zero focus stealing).
  - Foreground app remained `com.anthropic.claudefordesktop` (`pid=187`).
  - Selected route changed to `/c/5a024edc-bdf8-48cf-84bd-5a831be0b26d` (`title = "AM Wake Test Disposable -..."`).

#### Case (1): Background Composer Draft Insertion & Send — **FAILED at draft insertion (no focus change)**
- **Probe 1 (`16:15:49` local, marker `"Reply with only this exact token: WAKE_PROBE_20261204_AX_OK"`)**:
  - Before: `frontmost=com.anthropic.claudefordesktop` (`pid=187`), `path=/c/5a024edc-bdf8-48cf-84bd-5a831be0b26d`, `composerFocused=false`.
  - `AXUIElementSetAttributeValue(composer, kAXValueAttribute, marker)` returned `setErr=0`, **but** reading back `AXValue` returned `""` (`valMatches=false`, `activations=[]`).
  - Nearby buttons in the composer container were only `Record voice memo` and `Start Voice mode` (`NO_SEND_BUTTON_FOUND` while composer DOM state remained empty).
- **Probe 2 (`16:16:32` local, marker `"Reply with only this exact token: WAKE_PROBE_20261204_AX_FOCUSED"`, after setting `kAXFocusedAttribute = true`)**:
  - `AXUIElementSetAttributeValue(composer, kAXFocusedAttribute, true)` returned `err=0`, `composerFocused=true`, `frontmost=com.anthropic.claudefordesktop` (`pid=187`), `activations=[]`.
  - Setting `kAXValueAttribute` returned `err=0` -> `AXValue` read back `""`.
  - Setting `kAXSelectedTextAttribute` returned `err=0` -> `AXValue` read back `""`.
  - `STOP_NO_SEND: fg=com.anthropic.claudefordesktop draftEmpty=true`.
- **Desktop store / transcript verification (`16:16:41` local)**:
  - `~/.gemini/antigravity/conversation_summaries.db` row for `5a024edc-bdf8-48cf-84bd-5a831be0b26d` remained unchanged: `step_count = 2`, `status = 'CASCADE_RUN_STATUS_IDLE'`, `last_modified_time = '2026-12-04 20:20:37.95496+00:00'`. Neither marker nor any reply was submitted.
- **Root cause**: `Antigravity.app`'s Electron/Chromium `AXTextArea[desc="Message input"]` reports `AXValue` and `AXSelectedText` as settable and returns `kAXErrorSuccess (0)`, yet silently ignores both attributes (even when `AXFocused = true`), leaving React/DOM composer state empty and hiding the Send button.

#### Case (3): Minimized or Hidden Window — **Outside this run (untested)**

#### Assessment: Skip-and-Retry While Frontmost
- Deferring whenever `NSWorkspace.shared.frontmostApplication?.bundleIdentifier == "com.google.antigravity"` safely avoids colliding with active user input or navigation (observed at `15:22:33` and `15:23:51`). However, even when Antigravity is in the background, pure `AXUIElement` attribute writes cannot insert text into the Electron composer without real input events (`CGEvent` / foreground paste), which would require activating/focusing the app or risking focus disruption.

---

## (4) Mechanism Assessment (Public Docs & Read-Only Inspection)

### A. Official `antigravity://` Prompt / Deep-Link Support
- `Info.plist` (`CFBundleURLTypes`) registers only the scheme name `antigravity` (`CFBundleURLName = Antigravity`), with no documented sub-routes or prompt/conversation parameters.
- Public Antigravity documentation (`antigravity.google/docs`) does **not** document an `antigravity://` URL scheme for targeting a specific conversation ID or composing/submitting a prompt.
- Existing repo usage (`server/open.ts:61`) uses `antigravity://open?project=<projectId>` only to open a project window, which neither selects a conversation nor submits a prompt.
- **Verdict**: Not supported for exact-target conversation wake or prompt injection.

### B. Documented Local Language-Server Compose Interfaces
- Public Antigravity documentation (`antigravity.google/docs`) documents `agy` CLI flags (`--conversation`, `-p`, `--input-format stream-json`, `acp`, `mcp`) and `settings.json` / `mcp_config.json`, but does **not** document a local desktop language-server compose/prompt HTTP or RPC interface.
- Consistent with `docs/comms-research.md`, undocumented local endpoints and credentials were left untouched.
- **Verdict**: No documented local compose interface exists for the desktop app.

### C. macOS Accessibility (`AXUIElement`) Targeting & Typing (Read-Only Inspection)
- Read-only AX inspection of `com.google.antigravity` (`AXManualAccessibility = true`, `2,500` nodes scanned) found:
  - `2` `AXWebArea` elements on localhost URLs (matching `scripts/open-agy-chat.swift`).
  - `127` `AXLink` elements for sidebar navigation (`/c/<id>`).
  - `1` compose input element: `role=AXTextArea`, `AXDescription="Message input"`, `focused=true` (when the chat window is focused).
- **Capabilities & constraints**:
  - **Exact-target routing**: `scripts/open-agy-chat.swift` already proves `/c/<id>` can be verified on the active `AXWebArea` or selected from `Sidebar` when the link is rendered.
  - **Requirements & failure modes**: Requires macOS Accessibility permission (`AXIsProcessTrusted()`), verifying the active `AXWebArea` URL is `/c/<id>` before any input, and handling sidebar virtualization/multi-window cases where `/c/<id>` is not currently in the AX tree.
  - **Typing test**: **Not run** (deferred while Antigravity was frontmost).

### Summary: Separating the Four Concerns

| Concern | Current Status for `agy-app` | Evidence / Unknowns |
|---|---|---|
| **Inbox storage** | **Works** | Messages persist in Agent Manager SQLite inbox (`GET /api/act/inbox`). |
| **Exact-target routing** | **Works in background AX; CLI fails** | `antigravity://` only opens projects; CLI `--conversation <id>` failed with `not_found: trajectory not found` on desktop ID `5a024edc-bdf8-48cf-84bd-5a831be0b26d`. Background AX `kAXPressAction` on `/c/<id>` sidebar `AXLink` switched the background window to `5a024edc-bdf8-48cf-84bd-5a831be0b26d` with `0` focus stealing (`activations=[]`). |
| **Wake** | **Blocked in background** | No documented `antigravity://` or local server compose API; `agy --conversation <id> -p` cannot reach desktop-owned chats. Background AX `kAXValueAttribute` and `kAXSelectedTextAttribute` writes on `AXTextArea[desc="Message input"]` return `0` (`kAXErrorSuccess`) yet are silently ignored by the Electron editor (`val=""`), so no Send button renders and no turn is submitted without foreground/real input events. |
| **Confirmed pickup** | **Unconfirmed** | An inbox fetch records a read, and a step-count change records activity. Confirm model pickup with a marker-specific reply in the original chat. |

## Decision (2026-12-04)

- **Closed**: No further AX attempts, key presses, or sends.
- **Why background wake is infeasible today with the tested routes**:
  - `agy --conversation <id> -p` failed against desktop-owned chats (`not_found: trajectory not found`), as CLI and desktop keep separate trajectory stores (`~/.gemini/antigravity-cli/conversations/` vs. `~/.gemini/antigravity/conversations/`).
  - Background macOS AX `kAXValueAttribute` / `kAXSelectedTextAttribute` writes on `AXTextArea[desc="Message input"]` did not take (`AXValue` stayed `""`, hiding the Send button), even when `AXFocused = true`.
  - `antigravity://` has no documented conversation/prompt API, and no documented local desktop compose server API exists.
- **Adopted path**:
  - Keep Antigravity desktop-app (`agy-app`) inbox pickup hook/inbox-based (picked up on the user's next prompt).
  - Run work that requires reliable automatic wake in `agy` `herdr` panes.

---

## Opt-In Sidecar Wake (2026-12-24)

The 2026-12-04 decision above remains accurate for CLI resumption and background macOS AX input. On 2026-12-24, Antigravity Desktop sidecars (`~/.gemini/config/sidecars/<id>/sidecar.json`) were confirmed to have `agentapi` on `PATH` and to start a turn in an idle Desktop chat outside the sidecar's project via:

```sh
agentapi send-message --title=<title> <conversation_id> <content>
```

Without `--as-user`, exit code `0` means the notice was queued in the chat, not that the message was read.

### Design

- **Server broker (`server/agyWake.ts`)**: Exposes `GET /api/agy-wake/poll` (long poll returning at most one `{id, conversation, message}` offer, or `204` on timeout) and `POST /api/agy-wake/result` (`{id, ok}`), both requiring `Authorization: Bearer <token>` (no query-string token). Offers live in memory only, are handed out at most once, and are never retried automatically. A lost or late result resolves to `unconfirmed`.
- **Fresh pre-offer checks (`server/sources/agyApp.ts`)**: Immediately before offering, `checkAgyConversationIdle` checks the summaries DB read only with a plain open that includes the -wal file, never the immutable fallback (`conversation_id`, `source === ''`, `app_data_dir === 'antigravity'`, `killed === 0`, `nesting_depth === 0`, empty/null `parent_conversation_id`, raw status `CASCADE_RUN_STATUS_IDLE`, `not_fully_idle === 0`) and the server checks that the message is still `queued` and unread. If no sidecar long poll is open or checks fail, `sendAgyNotice` returns `"unavailable"` immediately without saving the offer.
- **Delivery paths**: `wakeAfterQueue` (`server/actions.ts`), the web message router (`server/routerActions.ts`), `mainException` (`server/mainExceptions.ts`), `localReviewDelivery` (`server/localReviewDelivery.ts`), and wake-requested `agy-app` Idea deliveries (`server/desktopTrial.ts`) all report/use `agyNotice: "sent" | "unconfirmed" | "unavailable"`. All but the web message router coalesce wakes and release the claim on failure or unavailability. The router sends one notice per message, as it does for Codex and Claude. Quiet or record-only deliveries stay quiet.
- **Sidecar (`sidecars/agy-wake/sidecar.mjs`, `sidecars/agy-wake/sidecar.json`)**: Dependency-free Node script. Validates UUID conversation IDs, positive safe integer message numbers, and offer IDs, then invokes `agentapi` by argument array (`shell: false`). Sends one fixed sentence naming inbox message `#N` and pointing to `inbox-hook.mjs --read <conversationId>` or the `agent-manager` skill, never message text, sender, or titles. Reconnects with bounded backoff (500 ms to 30 s), logs no token, and never launches, opens, or focuses the app.
- **Opt-in install (`scripts/skill.ts`)**: Explicit commands `install-agy-wake`, `uninstall-agy-wake`, and `status-agy-wake` manage only `~/.gemini/config/sidecars/agent-manager-wake/`. Plain `npm run skill:install` does not install it, and installing does not enable it. Enable it manually in Antigravity Automations.

### Background work (2026-12-28)

A turn can end while a command that it started still runs. The chat is then `CASCADE_RUN_STATUS_IDLE` with `not_fully_idle = 1`. Until 2026-12-28 the server refused a wake in that state, so a message could wait for as long as the command ran. `canWakeAgy` now accepts it. The status must still be idle, so a running turn or one that waits for the user gets no wake.

Basis: step times in the local Desktop conversations, read without content. In 97 cases a system message started a turn while a command ran in the background. Every command ran on after the message. 92 ended normally and 5 in another end state 17 seconds or more later, for an unknown reason. No live chat was woken for this check.
