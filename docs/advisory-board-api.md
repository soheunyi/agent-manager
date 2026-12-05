# Advisory Board API, Store & Flow Contracts

Status: published by W1 (`board-store`) for W2 (`board-flow`) and W3 (`board-ui`).
Shared TypeScript types live in [`shared/types.ts`](../shared/types.ts) and [`shared/places.ts`](../shared/places.ts).

---

## 1. Authentication & Conventions

All `/api/...` routes follow the existing Agent Manager auth rules:
- `GET` requests accept `Authorization: Bearer <token>` or `?token=<token>`.
- `POST`, `PATCH`, `DELETE` requests require `Authorization: Bearer <token>` (query token rejected).
- `POST` and `PATCH` requests with JSON bodies require `Content-Type: application/json` (415 otherwise).
- Errors return `{ "error": "<message>" }` with standard status codes (`400`, `401`, `403`, `404`, `409`, `415`, `501`, `502`).

---

## 2. HTTP Endpoints

### A. Board & Seat Setup (Page APIs)

| Method & Path | Purpose | Request Body | Response (`200`) |
|---|---|---|---|
| `GET /api/workstreams/:wsId/board` | Read view for a workstream's board (optional `?topicId=<id>`). Returns `board: null` + empty arrays + `presets` if not yet initialized. | — | `BoardReadView` |
| `POST /api/workstreams/:wsId/board` | Idempotently create/ensure the standing board for a workstream. Seeds `BOARD_PRESET_ROLES` on initial creation unless `seedPresets: false` or `seats` is provided. | `BoardEnsureRequest` (optional `{}`) | `BoardReadView` |
| `GET /api/boards/:boardId` | Read view by board ID (optional `?topicId=<id>`). | — | `BoardReadView` |
| `POST /api/boards/:boardId/seats` | Add a seat to a board. | `BoardSeatInput` | `BoardSeatView` |
| `POST /api/workstreams/:wsId/board/seats` | Auto-ensure board (without seeding presets) and add a seat. | `BoardSeatInput` | `BoardSeatView` |
| `PATCH /api/board/seats/:seatId` | Edit seat (`name`, `label`, `roleText`, `kind`, `model`, `paneId`, `agentId`, `position`, `active`). | `BoardSeatPatch` | `BoardSeatView` |
| `DELETE /api/board/seats/:seatId` | Remove or archive a seat (`active = 0` if it has messages/thoughts; hard-delete otherwise). Cancels any open request on the seat. | — | `{ id: string, deleted: boolean, active: boolean }` |
| `POST /api/board/seats/:seatId/start` | Start the seat's herdr pane and send its seat brief (delegates to W2 `startBoardSeat`). | `{}` | `{ seat: BoardSeatView, paneId: string, agentId: string \| null, message: string }` |
| `POST /api/board/seats/:seatId/revive` | Revive a stopped seat in its old pane when free (delegates to W2 `reviveBoardSeat`). | `{}` | `{ seat: BoardSeatView, paneId: string, agentId: string \| null, message: string }` |

**Seat validation rules:**
- `name`: lowercase handle `/^[a-z][a-z0-9-]{0,31}$/`, unique per board. Used for `@<name>` / `@ask <name>`.
- `label`: display name (1..64 chars, defaults from `name`).
- `kind`: `"claude" | "codex" | "agy"`.
- `roleText`: 0..4000 chars.
- `model`: optional string (`<= 120` chars) or `null`.

### B. Topics, Timeline & Flow Triggers (Page APIs)

| Method & Path | Purpose | Request Body | Response (`200`) |
|---|---|---|---|
| `GET /api/boards/:boardId/topics` | List topics on a board (`?includeArchived=1` to include archived). | — | `BoardTopicView[]` |
| `POST /api/boards/:boardId/topics` | Create a new topic on a board. | `BoardTopicCreateRequest` | `BoardTopicView` |
| `POST /api/workstreams/:wsId/board/topics` | Auto-ensure board and create a topic. | `BoardTopicCreateRequest` | `BoardTopicView` |
| `GET /api/board/topics/:topicId` | Full topic read view (topic, seats, messages with nested `thoughts`, flat `thoughts`, `activeRound`, `openRequests`, `roundRequests`, `rounds`). | — | `BoardTopicDetailView` |
| `PATCH /api/board/topics/:topicId` | Update topic (`title`, `mode`, `archived`). | `BoardTopicPatch` | `BoardTopicView` |
| `GET /api/board/topics/:topicId/messages` | List messages for a topic (each message includes `thoughts` triggered after it). | — | `BoardMessageView[]` |
| `POST /api/board/topics/:topicId/messages` | Post a user message to the topic (`mode: "open"` default, or `mode: "around"` for Around the Table). Interrupts any active chain on the topic, persists message, and invokes W2 `onUserBoardMessage`. | `BoardUserMessageRequest` | `{ message: BoardMessageView, topic: BoardTopicView }` |
| `POST /api/board/topics/:topicId/synthesize` | Trigger headless synthesis on the topic (delegates to W2 `synthesizeTopic`). | `{}` | `BoardMessageView` |
| `POST /api/board/topics/:topicId/interrupt` | Cancel open requests/round on the topic and reset `flowState` to `"waiting_user"` (delegates to W2 `interruptTopic` if available, else store cancel). | `{}` | `BoardTopicView` |

### C. Hand-Off Actions (Q16, Page APIs)

| Method & Path | Purpose | Request Body | Response (`200`) |
|---|---|---|---|
| `POST /api/board/messages/:messageId/send-to-main` | Queue the message (with topic/speaker header) to the workstream's Main thread via `managerMessage`. | `{ text?: string }` | `MessageView` (`202` if queued for desktop app, `200` if submitted to herdr, `409` if no Main thread, `502` on delivery error) |
| `POST /api/board/messages/:messageId/save-finding` | Save the message (or edited `text`, max 500 chars) as a finding on `ideaId` (validated to belong to the board's workstream). | `BoardSaveFindingRequest` | `{ idea: string, at: number, text: string }` |

### D. Seat Actions (Agent-facing APIs)

| Method & Path | Purpose | Request Body / Query | Response (`200`) |
|---|---|---|---|
| `POST /api/act/board/reply` | Seat posts its answer for an open request. | `BoardReplyRequest` | `BoardReplyResponse` (`{ message, request, topic, roundCompleted }`) |
| `POST /api/act/board/summary` | Seat posts a side-chat summary on user request. | `BoardSummaryRequest` | `{ message: BoardMessageView, topic: BoardTopicView }` |
| `GET /api/act/board/context` | Read-only context for a seat (`?actor=<ref>` or `?seat=<id>`). Omits peer `around` messages in the active blind round. | — | `BoardContextResponse` |

**Reply & Summary Validation Rules:**
1. **Seat identity**: `actor` (manager ID, snapshot key, herdr pane ID, or `codex-thread:<id>`) must resolve to an active seat (by `seat.agentId` or `seat.paneId`). If `seat` is also provided, it must resolve to the exact same seat (`403` on mismatch).
2. **Open request (`board reply`)**:
   - If `requestId` is supplied: must exist (`404`), belong to the resolved seat (`403`), match `topicId` if supplied (`409` cross-topic error), have `status === "open"` or `status === "late"` (`409` duplicate/closed error), and not be expired (`expiresAt !== null && now > expiresAt` -> `409`).
   - If `requestId` is omitted: resolves the seat's single outstanding (`"open"` or `"late"`) request (`409` if none outstanding; `409` if `topicId` differs from the outstanding request's topic).
   - If `replyToMessageId` is supplied: must belong to the same topic (`409` if cross-topic).
   - `stance`: explicit `"held" | "refined" | "changed"`, or automatically parsed from a trailing `Stance: held|refined|changed` line in `text`.
   - Atomic SQLite update marks `board_requests.status = 'answered'`, enforces `unique(request_id)` on `board_messages`, and increments `round.turnCount` and `topic.chainCount`. In `around` mode, closing the last open request in the round automatically marks the round `"completed"` and sets `topic.flowState = "waiting_user"`.
3. **Summary (`board summary`)**:
   - Does not require an open floor request.
   - Validates `actor` -> active seat, `topicId` exists and belongs to `seat.boardId` (`403`/`409` if another board), topic is not archived (`409`), and `replyToMessageId` (if given) belongs to `topicId`.

### E. Live SSE & Places Integration

- `Snapshot` (`GET /api/snapshot` and `GET /api/events` SSE) includes:
  - `boards?: BoardView[]`
  - `boardSeats?: BoardSeatView[]`
  - `boardTopics?: BoardTopicView[]`
- `shared/places.ts`:
  - `Place` adds `{ kind: "advisor"; ws: WorkstreamView; seatId: string; seatName: string; seatLabel: string }`.
  - `placeIndex(agents, workstreams, ideas, boardSeats = [])` places active seats with `kind: "advisor"`, so `workerChanges` in `server/health.ts` never treats advisors as orchestrator workers, and `ideaAction(..., op: "assign")` refuses to reassign an advisor as a worker.

### F. File Outbox Ingestion (`<cwd>/.agent-manager/board/outbox/`)

Advisors that cannot reach `localhost` HTTP (such as Antigravity `agy` inside its sandbox) write directly to `<cwd>/.agent-manager/board/outbox/`, and `claude`/`codex` seats may fall back to the same outbox if HTTP is blocked (`server/boardOutbox.ts`).

- **Discovery & watching**: `server/main.ts` watches `<cwd>/.agent-manager/board/outbox` per workstream via `fs.watch` (debounced) plus a 15s fallback poll (`BoardOutboxWatcher`), including files already present on attach. Workstreams sharing a `cwd` share one watcher scoped to those workstream IDs.
- **Symlink & path safety**: Symlinks are rejected on every directory segment under `<cwd>` (`.agent-manager`, `board`, `outbox`, `done`) and on outbox files (`lstat` + `realpath` containment + `O_NOFOLLOW`). Hidden files and `.tmp`/`.part`/`.swp`/`~` files are ignored.
- **Reply file (`<requestId>.md`)**:
  - Filename must be `<uuid>.md`.
  - Headers (`key: value`), followed by a blank line (`\n\n`), then non-empty answer text:
    - `request: <requestId>` (required; must match filename UUID)
    - `seat: <name>` (required; lowercase seat handle matching the request's seat)
    - `stance: held|refined|changed` (optional)
    - Optional validated headers: `topic: <topicId>`, `workstream: <workstreamId>`, `actor: <agentRef>`, `reply_to: <messageId>`
  - Validates workstream ownership against the watched `cwd`, validates seat & open request, and delegates to the same `submitAuthorizedSeatReply` / `submitSeatReply` application logic as `POST /api/act/board/reply` (and triggers `onSeatBoardReply` + `scheduleRefresh`).
- **Summary file (`summary-<topicId>-<ts>.md`)**:
  - Filename must match `summary-<uuid>-<digits>.md`.
  - Headers (`key: value`), followed by a blank line (`\n\n`), then non-empty summary text:
    - `topic: <topicId>` (required; must match filename UUID)
    - `seat: <name>` (required; lowercase seat handle on the topic's board)
    - Optional validated headers: `workstream: <workstreamId>`, `actor: <agentRef>`, `reply_to: <messageId>`, `ts` / `timestamp`
  - Validates workstream ownership against the watched `cwd`, validates seat, and delegates to the same `submitAuthorizedSeatSummary` / `submitSeatSummary` application logic as `POST /api/act/board/summary`.
- **Archiving & retries**: Accepted files are atomically archived (`rename`) to `<cwd>/.agent-manager/board/outbox/done/`. Incomplete writes (empty file, missing blank line, empty body) wait for subsequent `fs.watch` events / fallback poll without rejecting; duplicate events and crash-recovery retries are deduplicated via `board_outbox_receipts` and `board_requests` without duplicate posts.

---

## 3. SQLite Storage Contract (`server/boardStore.ts`)

Migrations run automatically inside `Registry` constructor (`migrateBoardTables(db)`) and record versions in `schema_migrations`:
- `boards` (`id`, `workstream_id` unique, `created_at`, `updated_at`)
- `seats` (`id`, `board_id`, `name`, `label`, `role_text`, `kind`, `model`, `pane_id`, `agent_id`, `position`, `active`, `startup_state`, `startup_error`, `startup_at`, `last_seen_message_id`, `last_replied_at`, `created_at`, `updated_at`; unique `(board_id, name)`). `BoardSeatView.state` includes `"starting"` and `"failed"`, with `startupError` and `startupAt`.
- `topics` (`id`, `board_id`, `title`, `mode`, `flow_state`, `active_round_id`, `active_seat_id`, `chain_count`, `archived`, `created_at`, `updated_at`)
- `board_rounds` (`id`, `board_id`, `topic_id`, `mode`, `trigger_message_id`, `status`, `turn_count`, `created_at`, `completed_at`)
- `board_requests` (`id`, `board_id`, `topic_id`, `round_id`, `seat_id`, `mode`, `prompt_message_id`, `status`, `reply_message_id`, `prompted_at`, `late_at`, `expires_at`, `closed_at`, `error`; partial unique index `unique(seat_id) where status in ('open', 'late')`; `status` includes `'start_failed'` with concrete `error`)
- `board_messages` (`id`, `board_id`, `topic_id`, `round_id`, `request_id`, `speaker_type`, `seat_id`, `text`, `kind`, `stance`, `reply_to_message_id`, `asked_seat_ids`, `created_at`; partial unique index `unique(request_id) where request_id is not null`)
- `thoughts` (`id`, `board_id`, `topic_id`, `round_id`, `after_message_id`, `seat_id`, `thought`, `urge`, `selected`, `created_at`)
- `board_outbox_receipts` (`board_id`, `filename`, `kind`, `message_id`, `processed_at`; primary key `(board_id, filename)`)

Deleting a workstream (`registry.deleteWorkstream(id)`) deletes all associated board data inside its SQLite transaction.

### Key `BoardStore` Methods for W2

- **Boards & Seats**: `getBoard`, `getBoardByWorkstream`, `listBoards`, `listSeats(boardId)`, `listSeatViews(boardId, agents)`, `getSeat`, `getSeatByName`, `findSeatByAgentId`, `findSeatByPaneId`, `bindSeatAgent(seatId, agentId, paneId, now)`, `markSeatSeenMessage(seatId, messageId, now)`
- **Seat Startup Lifecycle**:
  - `markSeatStarting(seatId, now?)` -> sets `startup_state = 'starting'`, clears `startup_error`, sets `startup_at = now` so seat cards show `"starting"` while herdr/readiness runs (preserved across mid-startup `bindSeatAgent`).
  - `markSeatStartupSucceeded(seatId, binding?: { agentId?: string | null; paneId?: string | null }, now?)` -> clears `startup_state` and `startup_error` and optionally binds `agentId`/`paneId`.
  - `markSeatStartupFailed(seatId, error, now?)` -> sets `startup_state = 'failed'` and persists normalized concrete `startup_error` + `startup_at = now`.
- **Topics & Flow State**: `getTopic`, `getTopicView`, `listTopics`, `setTopicFlowState(topicId, { flowState, activeRoundId?, activeSeatId?, chainCount? }, now)`, `cancelTopicOpenState(topicId, now)`
- **Rounds & Requests**: `createRound({ boardId, topicId, mode, triggerMessageId, now })`, `getRound`, `listRounds`, `completeRound(roundId, status, now)`, `openRequest({ boardId, topicId, roundId, seatId, mode, promptMessageId, expiresAt?, now })` (enforces one outstanding `'open' | 'late'` request per seat, `409` if already open/late), `markRequestLate(requestId, now)` (idempotently marks `'open'` as `'late'` while `now < expiresAt`, keeping request outstanding and reply-eligible until original round deadline), `markRequestStartFailed(requestId, error, now?)` (transitions `'open' | 'late'` to `'start_failed'` with concrete `error`), `recordRequestStartFailed({ boardId, topicId, roundId, seatId, mode, promptMessageId, error, now? })` (persists a `'start_failed'` round entry even when startup failed before `openRequest`), `hasOutstandingRequests(roundId)`, `getRequest`, `getOpenRequestForSeat`, `listOpenRequests(topicId?)`, `listRoundRequests(roundId)`, `listTopicRequests(topicId)`, `closeRequest(requestId, status, now)` (returns `400` for `'open' | 'late' | 'answered' | 'start_failed'`).
- **Messages & Thoughts**: `getMessage`, `listMessages(topicId, opts?)`, `listMessagesSince(topicId, afterMessageId)`, `postSystemMessage(topicId, { text, kind, speakerType?, seatId?, roundId?, requestId?, replyToMessageId? }, now)` (defaults `speakerType: "system"` for `"no-answer"` and `"synthesis"` while keeping `seatId`/`seatName`/`seatLabel` for attribution), `recordThoughts(items, now)`, `listThoughts(topicId)`

---

## 4. Exported Flow Interface for W2 (`server/boardFlow.ts`)

`BoardFlowContext` and `BoardFlowStartResult` are defined and exported from `server/boardStore.ts` (and may be re-exported by `server/boardFlow.ts`).
`server/main.ts` imports the following exact named functions from `./boardFlow.ts`:

```ts
import type { BoardFlowContext, BoardFlowStartResult } from "./boardStore.ts";

export type { BoardFlowContext, BoardFlowStartResult };

/**
 * Called on every snapshot refresh in server/main.ts (poll + HerdrWatcher change).
 * Detects turn-end without board reply (marks request `no_answer` + posts/records),
 * handles request timeouts, and advances open/around rounds.
 */
export async function onBoardSnapshot(
  ctx: BoardFlowContext,
  snapshot: Snapshot,
): Promise<void>;

/**
 * Called asynchronously right after POST /api/board/topics/:topicId/messages persists a user message.
 * Starts around-the-table or open conversation (direct @ask or inner thoughts -> prompt seat).
 */
export async function onUserBoardMessage(
  ctx: BoardFlowContext,
  topicId: string,
  message: BoardMessageView,
  options?: { mode?: BoardTopicMode },
): Promise<void>;

/**
 * Called asynchronously right after POST /api/act/board/reply validates and persists a seat reply.
 * Advances around-the-table completion or open conversation (@ask, inner thoughts, 6-turn cap).
 */
export async function onSeatBoardReply(
  ctx: BoardFlowContext,
  topicId: string,
  message: BoardMessageView,
  request: BoardRequestView,
): Promise<void>;

/**
 * Called by POST /api/board/topics/:topicId/synthesize.
 * Runs headless synthesis over the topic thread, persists a kind="synthesis" message, and returns it.
 */
export async function synthesizeTopic(
  ctx: BoardFlowContext,
  topicId: string,
): Promise<BoardMessageView>;

/**
 * Called by POST /api/board/seats/:seatId/start.
 * Spawns a herdr pane in the workstream's workspace, starts the seat agent, binds paneId/agentId,
 * and sends the seat brief prompt.
 */
export async function startBoardSeat(
  ctx: BoardFlowContext,
  seatId: string,
): Promise<BoardFlowStartResult>;

/**
 * Called by POST /api/board/seats/:seatId/revive.
 * Resumes a stopped seat in its old pane when free (reusing server/open.ts resumeStopped),
 * rebinds seat paneId/agentId, and returns the result.
 */
export async function reviveBoardSeat(
  ctx: BoardFlowContext,
  seatId: string,
): Promise<BoardFlowStartResult>;

/**
 * Called by POST /api/board/topics/:topicId/interrupt.
 * Cancels active round/open requests and resets topic flowState to "waiting_user".
 */
export async function interruptTopic(
  ctx: BoardFlowContext,
  topicId: string,
): Promise<BoardTopicView>;
```

### Lifecycle Wiring in `server/main.ts`
1. `refresh()` reconciles seat agents (`registry.boards.reconcileSeatAgents(agents, now)`), adds `boards`, `boardSeats`, `boardTopics` to `Snapshot`, broadcasts SSE if changed, and calls `onBoardSnapshot(boardFlowContext(), next)` (error-guarded, serialized).
2. `POST /api/board/topics/:topicId/messages` persists the user message via `registry.boards.postUserMessage(...)`, schedules refresh, responds `200`, and fires `onUserBoardMessage(boardFlowContext(), topicId, message, { mode })`.
3. `POST /api/act/board/reply` validates seat identity + open request via `submitBoardReply(...)`, schedules refresh, responds `200`, and fires `onSeatBoardReply(boardFlowContext(), topic.id, message, request)`.
4. `POST /api/board/topics/:topicId/synthesize`, `POST /api/board/topics/:topicId/interrupt`, `POST /api/board/seats/:seatId/start`, and `POST /api/board/seats/:seatId/revive` await the corresponding `boardFlow.ts` helper, trigger `refresh()`, and return the JSON result.
