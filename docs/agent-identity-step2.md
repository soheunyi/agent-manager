# Agent Identity Step 2 Design: Session Keys, `product:session` Index, and Reconcile Rules 1–4

Status: design only (2026-12-04). Based on `docs/agent-identity-plan.md` (including Decisions Q1–Q17), Step 1 (`3e1caef`), passive `herdr` sampling, immutable read-only inspection of `~/.gemini/antigravity-cli/` and `~/.config/agent-manager/registry.db`, and a full inventory of `server/`, `shared/`, `web/`, `scripts/`, and `plugin/`.

---

## 1. Per-Product Key Formats & `AgentView` Contract (Q1, Q5, Q6)

Per Q1, view keys move from `herdr:<pane>` to `<product>:<session>` in Step 2, with `pane:<paneId>` (Q5) as the temporary key when no verified session ID is known. Per Q6, desktop-app rows and `herdr` CLI rows stay separate products/sources and never join on `cliSessionId` or Codex thread IDs.

| Source | Kind | `product` value | Canonical `AgentView.key` | `AgentView.session` | Notes |
|---|---|---|---|---|---|
| `herdr` (live, known session) | `claude` | `claude` | `claude:<session>` | `{ product: "claude", id: session }` | Separate from `claude-app` (Q6) |
| `herdr` (live, known session) | `codex` | `codex` | `codex:<session>` | `{ product: "codex", id: session }` | Separate from `codex-app` (Q6) |
| `herdr` (live, accepted session) | `agy` | `agy-cli` | `agy-cli:<session>` | `{ product: "agy-cli", id: session }` | Separate from `agy-app` |
| `herdr` (live, known session) | other `<k>` | `<k>` | `<k>:<session>` | `{ product: k, id: session }` | Extensible fallback |
| `herdr` (live, no session or rejected/ambiguous) | any / `unknown` | `herdrProduct(kind)` or `null` | `pane:<paneId>` | `null` | Q5 temporary key; `sessionUnknown: true` |
| `herdr` (stopped, retained session, unique in snapshot) | any | `herdrProduct(kind)` | `<product>:<session>` | `{ product, id: session }` | Same key across live → stopped → resumed |
| `herdr` (stopped, no session or colliding key) | any | `herdrProduct(kind)` or `null` | `herdr-stopped:<row.id>` | `null` or `{ product, id: session }` | Preserves `STOPPED_KEY` when `pane:<id>` cannot be reused or pre-Step-4 duplicates exist |
| `claude-app` | `claude` | `claude-app` | `claude-app:<sessionId>` | `{ product: "claude-app", id: sessionId }` | `sessionId` is `local_...`; `cliSessionId` stays informational only (Q6) |
| `codex-app` | `codex` | `codex-app` | `codex-app:<threadId>` | `{ product: "codex-app", id: threadId }` | Separate from `codex:<threadId>` (Q6) |
| `agy-app` | `agy` | `agy-app` | `agy-app:<conversationId>` | `{ product: "agy-app", id: conversationId }` | Separate from `agy-cli:<id>` |
| `claude-subagent` | `claude` | `claude-subagent` | `claude-subagent:<sessionId>:<agentId>` | `{ product: "claude-subagent", id: "<sessionId>:<agentId>" }` | `parentKey` must update if parent `herdr` Claude pane rekeys |

### `shared/types.ts` additions

```ts
export interface AgentSessionRef {
  product: string;
  id: string;
}
```

On `AgentView`:
- `session?: AgentSessionRef | null;` — populated by source readers / post-reconcile projection.
- `sessionUnknown?: boolean;` — `true` for live `herdr` views with no accepted session (`pane:<paneId>`), used by Step 5 revive/duplicate checks and health diagnostics.
- Update `AgentView.key` JSDoc from `` `<source>:<native id>` `` to describe `<product>:<session>`, `pane:<paneId>`, `herdr-stopped:<id>`, and app keys.

---

## 2. Empirical Findings: `agy-cli` Flicker & CLI Store Metadata

All findings below distinguish **Observations** (directly seen in tool output), **Inferences**, and **Unknowns**. No conversations were created or prompted.

### 2.1 Passive `herdr` Sampling Over 73 Seconds

- **Observation (`2026-12-04T22:19:53Z` to `2026-12-04T22:21:06Z`, 8 samples across 73 s via `herdr agent get` and `herdr agent list`)**:
  - Sampled 8 idle/done `agy` panes (`w6:pG`, `w8:pE`, `w8:p8`, `w8:p4`, `w6:pK`, `w6:pF`, `w6:pD`, `w8:pD`).
  - Zero session flicker occurred across the 73-second window:
    - Six panes held constant `agent_session`: `w8:p8` (`f4add3fa-...`), `w8:p4` (`d426e53b-...`), `w6:pK` (`b6323ee2-...`), `w6:pF` (`25deddf3-...`), `w6:pD` (`f38dd18e-...`), `w8:pD` (`f7c1432d-...`).
    - Two panes continuously omitted `agent_session`: `w6:pG` (`main-hydrogen-2`, `terminal_title: "agy --model gemini-4-hydrogen-medium"`, `state_change_seq: 266`) and `w8:pE` (`terminal_title: "agy --conversation=2bea1abd-864c-486c-87a5-37ae15f0560b"`, `state_change_seq: 503`).
  - `server/usage.ts` executes `agy -p "/usage" --output-format json` (`cwd: os.tmpdir()`) at most once every 5 minutes (`log/cli-20261204_171424.log` at 17:14:24, `log/cli-20261204_171924.log` at 17:19:24, prior to sampling). `/usage` created **no** rows in `conversation_summaries.db`.
- **Observation (`~/.config/agent-manager/registry.db?immutable=1` + `~/.gemini/antigravity-cli/conversation_summaries.db?immutable=1`)**:
  - On `2026-12-04` between `19:12:59Z` and `19:15:39Z` (prior to commit `ab737da`), `w8:p8` (`step0`) churned through 12 spurious `agents` rows (`8fd4a464` through `21c35867`) every 5–35 s.
  - Every one of those 12 `agent_session` UUIDs (`9a3b2e52`, `d72edb37`, `ee88bf0e`, `dcf6ffe3`, `94523172`, `abadddc5`, `0bff13a5`, `0f0fad9a`, `5ee05957`, `ec050421`, `ecfb9b82`, `9b7396dc`) corresponds 1:1 with a headless `agy -p` advisor/inner-thought run created in `/private/var/folders/.../T/...` seconds earlier (`last_user_input_time` at `19:12:57Z`..`19:15:38Z`).
  - During that burst, `w8:p8`'s real session row `52581a3b` (`f4add3fa`, `last_modified_time = 19:17:18Z`) was marked `ended_at = 19:14:09Z`, and `21c35867` remained live on `w8:p8` stuck on `9b7396dc` because `ab737da` froze `w8:p8` onto its current row. Meanwhile, `w8:p4` (`d426e53b`) and `w8:p6` (`88c3b097`) did not flicker during that same burst.
- **Inference**:
  - `agy -p "<prompt>"` (non-slash headless prompts) writes full conversation state to `~/.gemini/antigravity-cli/`, and `herdr`'s `antigravity_cli` detector picks up the newest store entry when a pane's session is unresolved or re-detected, causing flicker when `agy -p` runs concurrently.
  - Because `registry.db` row `21c35867` on `w8:p8` currently holds the stale `agy -p` ID `9b7396dc` while `herdr` now reports `f4add3fa`, Step 2 Rule 2 will naturally heal `w8:p8` back to `f4add3fa` once enabled.
- **Unknowns**:
  - Exact internal heuristic in `herdr` determining why `w8:p8` (whose `terminal_title` shows `... --conversation `) flickered while `w8:p4`/`w8:p6` did not, and why `w8:pE` (`--conversation=2bea1abd-...`) omits `agent_session` in `herdr`.
  - Whether `agy -p "/usage"` or a live `agy -p` burst during an active turn triggers flicker on other idle panes today (no `agy -p` prompt ran during our 73 s passive window).

### 2.2 CLI Store Metadata (`~/.gemini/antigravity-cli/`, Immutable Read-Only Inspection)

- **Observation (`conversation_summaries.db`, 114 rows)**:
  - Relevant columns in `conversation_summaries`: `conversation_id`, `title`, `preview`, `step_count`, `last_modified_time`, `workspace_uris` (JSON array of `file://` URIs), `status`, `source`, `project_id`, `agent_name`, `parent_conversation_id`, `nesting_depth`, `killed`, `last_user_input_time`, `last_user_input_step_index`, `app_data_dir`, `raw_summary`.
  - **WAL lag (`-wal` file)**: `conversation_summaries.db-wal` was 597,432 bytes while `conversation_summaries.db` lagged by minutes. Under `?immutable=1`, `25deddf3` (`w6:pF`) appeared as `step_count = 0`, `title = ""`, `last_modified_time = 0001-01-01 00:00:00+00:00`, even though `annotations/25deddf3-....pbtxt` already existed with `title:"CloneCast Snapshot Vs Pooled Training Comparison"`. Thus runtime reads in `agyCli.ts` must keep plain `{ readOnly: true }` first (to read `-wal`) and use `immutable=1` only as fallback.
  - **Cross-tab of all 115 rows** (`title == ''` vs `last_user_input_step_index == -1`, after the active session flushed from 114 → 115):
    - `title != ''` and `last_user_input_step_index >= 0`: 18 rows (interactive multi-turn CLI chats).
    - `title != ''` and `last_user_input_step_index == -1`: 17 rows (includes interactive CLI chats started with an initial positional prompt such as `094d0dbe`, `a0230c5b`, `772d0acf`, `f26838dd`, `da25fb6b`, `bc566d0f`, plus older chats).
    - `title == ''` and `last_user_input_step_index == -1`: 80 rows (includes all 19 identified `agy -p` rows, 0-step/empty placeholders like `25deddf3`/`fe17a270`, and pre-May-2026 legacy rows).
  - **Per-conversation DBs (`conversations/<id>.db`)**:
    - `trajectory_meta` (`trajectory_type = 4`, `source = 17`) and `steps` (`step_type` 14, 15, 132) are structurally identical between `agy -p` (`9b7396dc`) and interactive sessions (`094d0dbe`, `f4add3fa`). They do **not** distinguish `agy -p` from interactive.
  - **Sidecar metadata (`annotations/<id>.pbtxt` and `history.jsonl`)**:
    - All 19 identified `agy -p` runs (`9a3b2e52`..`9b7396dc`, `4a64c5e3`, `82d1fda6`, `3efc9f24`, `9258ca69`, `55e276d8`, `6ea2fbdb`, `8f234b22`) have:
      1. `title = ""` in `conversation_summaries.db`.
      2. **No** `annotations/<conversation_id>.pbtxt` file.
      3. **No** entry in `history.jsonl`.
      4. `last_user_input_step_index = -1`.
    - Conversely, all 26 recent interactive CLI sessions inspected (`094d0dbe`, `25deddf3`, `2bea1abd`, `f4add3fa`, `d426e53b`, `b6323ee2`, `f7c1432d`, `772d0acf`, `a0230c5b`, `f26838dd`, etc.) have `annotations/<conversation_id>.pbtxt` containing `title:"..."`, and `094d0dbe` already had a non-empty `title` and `.pbtxt` at `step_count = 1`.
    - Interactive runs invoked with `cwd = os.tmpdir()`? Never for real panes; `agy -p` runs invoked by `usage.ts` or temp scripts have `workspace_uris` in `/private/var/folders/.../T` or `/tmp/...`, whereas `agy -p` invoked inside a repo (`82d1fda6`, `3efc9f24`, `9258ca69`, `55e276d8`) has that repo's URI in `workspace_uris`.

### 2.3 Verifying Interactive `/new` or `/resume` vs Flicker in One Pane

- **How `agy -p` is excluded**:
  1. **Workspace match**: Parse `workspace_uris` (reusing `parseWorkspaceUris` from `server/sources/agyApp.ts`) and require canonical path equality against `paneCwd` (normalize `fs.realpathSync` so `/tmp` vs `/private/tmp` and trailing slashes match). Exclude temp directories (`os.tmpdir()`, `/tmp`) unless `paneCwd` itself is that exact path.
  2. **Non-headless interactive evidence**: Require at least one of:
     - `title` in `conversation_summaries` is non-empty, **OR**
     - `~/.gemini/antigravity-cli/annotations/<conversation_id>.pbtxt` exists (covers WAL-lagging interactive sessions like `25deddf3`), **OR**
     - `last_user_input_step_index >= 0` (explicit interactive TUI follow-up).
     *(Optional secondary signal: `history.jsonl` entry with matching `conversationId`.)*
- **How real `/new` or `/resume` is distinguished from another interactive chat in the same folder**:
  - Require `candidateActivityAt > baselineAt`, where:
    - `candidateActivityAt` = `max(parseAgyCliTimestamp(last_modified_time) ?? 0, parseAgyCliTimestamp(last_user_input_time) ?? 0)` (rejects `0001-01-01` placeholders).
    - `baselineAt` = `max(livePaneRow.created_at, currentSessionActivityAt ?? 0)`.
- **Unknowns (unverified without creating/resuming probe conversations)**:
  - Whether typing `/new` or `/resume <old_id>` **before** sending the first prompt updates `last_modified_time` or creates `annotations/<id>.pbtxt`.
  - **Consequence for the design**: If `/new` or `/resume` leaves `step_count = 0` / stale `last_modified_time` until the user sends a prompt, Rule 2 will defer switching until the first prompt in the new/resumed chat updates `last_modified_time` and `title`/`.pbtxt` (at most one turn latency, zero false switches).

---

## 3. Schema Additions, Indexes, and Zero-Migration Compatibility

### 3.1 SQLite DDL (`server/registry.ts`)

Add columns idempotently in `ensureAgentColumns()` (matching existing `ensureIdeaColumns` / `ensureAgentColumns` pattern, **no** backfill of existing rows in Step 2):

```sql
alter table agents add column product text;
alter table agents add column session_unknown integer not null default 0;
```

Add indexes in `Registry` constructor (after `ensureAgentColumns()`):

```sql
create unique index if not exists agents_product_session
  on agents(product, agent_session)
  where product is not null and agent_session is not null;

create index if not exists agents_legacy_session
  on agents(source, kind, agent_session)
  where agent_session is not null;
```

Existing indexes retained unchanged:
- `agents_external` (`unique index on agents(source, external_id) where external_id is not null`) — preserves Q6 separation for `claude-app`, `codex-app`, `agy-app`, `claude-subagent`.
- `agents_pane` (`index on agents(source, pane_id) where ended_at is null`).

### 3.2 How Old Rows Work Without a Step-2 Data Migration

Inspected `~/.config/agent-manager/registry.db` (`?immutable=1`, 196 rows: 120 external app/subagent rows, 76 `herdr` rows, 16 `unknown` ended rows):

1. **DDL safety**: Because `product` starts `NULL` on all pre-existing rows, creating the partial unique index `agents_product_session` (`where product is not null and agent_session is not null`) succeeds immediately even if an unmigrated DB contains pre-Step-2 duplicate `(source, kind, agent_session)` rows.
2. **External rows (`source !== "herdr"`)**: `matchExternal` continues matching `(source, external_id)` via `agents_external`, and sets `product = v.source` on insert/touch. Keys stay `claude-app:<id>`, `codex-app:<id>`, `agy-app:<id>`, `claude-subagent:<session>:<agent>`.
3. **Old live or stopped `herdr` rows with `agent_session IS NOT NULL`**:
   - Lookup queries:
     ```sql
     select * from agents
      where (product = ? or (product is null and source = 'herdr' and kind = ?))
        and agent_session = ?
      order by (product is not null) desc, (ended_at is null) desc, created_at asc, id asc
      limit 1
     ```
     (Matches Step 4's oldest-survivor rule while preferring an already-normalized or live row.)
   - On match, lazily sets `product = herdrProduct(v.kind)` **only if** no other row already holds `(product, agent_session)` (prevents `UNIQUE constraint failed` before Step 4 merges legacy duplicates).
4. **Old live `herdr` rows with `agent_session IS NULL`** (e.g., `w6:pG`, `w8:pE`):
   - Matched by `(source = 'herdr', ended_at is null, pane_id = ?, kind = ?)`, emitted with `key = "pane:<paneId>"` and `session_unknown = 1`.
5. **Old contaminated `herdr` rows** (e.g., `w8:p8` row `21c35867` stuck on `agy -p` session `9b7396dc` while pane runs `f4add3fa`):
   - `f4add3fa` has `last_modified_time = 19:17:18Z > 21c35867.created_at (19:15:39Z)`, non-empty `title`, `annotations/f4add3fa.pbtxt`, and matching `workspace_uris`, so Rule 2 accepts `f4add3fa`, sets `ended_at` on `21c35867`, and revives `52581a3b` (`f4add3fa`).
6. **Old ended `herdr` rows (`ended_at IS NOT NULL`)**:
   - `stoppedHerdrView(row, usedKeys)` emits `<herdrProduct(row.kind)>:<row.agent_session>` when `row.agent_session` is non-null and not already in `usedKeys`; otherwise emits `herdr-stopped:<row.id>`. This guarantees unique view keys in snapshots even before Step 4 deduplicates legacy rows.

---

## 4. Exact Reconcile Algorithm: Rules 1–4, Temporary Keys, Rekeying, Precedence & Ambiguity

### 4.1 Inputs & Store Verifier Interface

`Registry.reconcile(views, now, herdrOk, options?)` accepts an optional `verifyAgySession?: (q: { candidateSession: string; currentRow: RegistryRow | null; paneCwd: string | null }) => "verified" | "rejected" | "unverified"`.
- In production (`server/main.ts`), `verifyAgySession` uses `agyCliReader` (extended to return `title`, `lastActivityAt`, `workspaceUris`, `lastUserInputStepIndex`, plus a cheap cached `fs.existsSync` check on `annotations/<cid>.pbtxt`).
- In unit tests without a store callback, `verifyAgySession` defaults to a policy hook (default `"unverified"`).

### 4.2 Two-Pass Reconcile for `herdr` Views (Order-Independent Precedence)

To avoid view-array-order bugs when two live panes report the same `agent_session` in one scan (flicker or Codex shared-daemon bug), reconcile runs in two passes inside one SQLite transaction (`begin` ... `commit`):

**Pass 0 — Snapshot-wide ownership claim resolution (`claimOwner(product, session)`)**:
For every `(product, session)` reported by ≥1 `herdr` view in `views`:
- Rank live candidate panes competing for `(product, session)`:
  1. **Existing live DB owner**: a pane whose current live DB row (`ended_at is null and pane_id = paneId`) already holds `(product, session)` wins unconditionally.
  2. **Session-less / new pane**: a pane with no live row or `livePaneRow.agent_session === null` outranks a pane that already has a different retained `agent_session` (for `agy-cli`, only if `verifyAgySession` does not return `"rejected"`).
  3. **Ambiguity tie-break**: if two panes at the same rank claim the same `(product, session)` (e.g., two newly-detected Codex panes reporting one shared daemon session, or two panes with different existing sessions both flickering to a new `S_new`):
     - For `agy-cli`: if neither already owns `S_new` and two panes with existing sessions both flicker to `S_new`, **both reject** `S_new` (stay on their existing sessions).
     - For non-`agy-cli` where two panes have no existing session: first pane in deterministic `paneId` order wins `(product, session)`; any losing pane treats `reportedSession` as `ambiguous` (handled as session-unknown `pane:<paneId>`, `session_unknown = 1`).

**Pass 1 — Per-view matching (Rules 1–4)**, recording `seenHerdr` (`Set<string>`) and returning `{ rows: Map<string, RegistryRow>, resolved: Map<AgentView, { row: RegistryRow; key: string; session: AgentSessionRef | null; sessionUnknown: boolean }> }`:

Let `paneId = v.herdr.paneId`, `kind = v.kind`, `product = herdrProduct(kind)`.
Let `livePaneRow` = live row in this pane (`select * from agents where source = 'herdr' and ended_at is null and pane_id = ? order by created_at desc limit 1`).

- **Case A: `kind === "unknown"` or `product === null`**:
  - Match `livePaneRow` only if `livePaneRow.kind === "unknown"`, else insert (`product = null, agent_session = null, pane_id = paneId, session_unknown = 1`).
  - Emitted key: `pane:<paneId>`, `session: null`, `sessionUnknown: true`.

- **Case B: Rule 1 — `product !== "agy-cli"` AND `reportedSession !== null` AND pane won `claimOwner`**:
  1. Look up `bySession` by `(product, reportedSession)` (including `product is null` legacy rows).
  2. **If `bySession` found**:
     - If `livePaneRow && livePaneRow.id !== bySession.id`: **Rule 4** — set `ended_at = now` on `livePaneRow`.
     - Update `bySession`: `pane_id = paneId`, `ended_at = null`, `last_seen_at = now`, `session_unknown = 0`, `kind = kind`, and backfill `product` if safe.
     - Keep `bySession.id` and all links.
  3. **Else (`bySession` not found)**:
     - If `livePaneRow` exists with matching product/kind AND `livePaneRow.agent_session === null` (**Q5 Re-keying**):
       - Update `livePaneRow` in-place: `agent_session = reportedSession`, `product = product`, `session_unknown = 0`, `last_seen_at = now`.
       - Retains `livePaneRow.id` and all links (`workstreams`, `workstream_threads`, `agent_ideas`, `agent_tasks`, `messages`, `status_events`, `board_seats`, `parent_id`).
     - Else:
       - If `livePaneRow` exists (different `agent_session` or different kind): **Rule 4** — set `ended_at = now` on `livePaneRow`.
       - Insert new row (`product`, `agent_session = reportedSession`, `pane_id = paneId`, `session_unknown = 0`).
  4. Emitted key: `${product}:${reportedSession}`, `session: { product, id: reportedSession }`, `sessionUnknown: false`.

- **Case C: Rule 2 — `product === "agy-cli"` AND `reportedSession !== null`**:
  1. **If `livePaneRow` exists with matching `agy` kind and `livePaneRow.agent_session !== null`**:
     - If `reportedSession === livePaneRow.agent_session`:
       - Match `livePaneRow`, `last_seen_at = now`, `session_unknown = 0`, backfill `product = "agy-cli"` if safe. Key: `agy-cli:${livePaneRow.agent_session}`.
     - Else (`reportedSession !== livePaneRow.agent_session`):
       - Require pane won `claimOwner` **AND** `verifyAgySession({ candidateSession: reportedSession, currentRow: livePaneRow, paneCwd }) === "verified"`.
       - **If verified** (real `/new` or `/resume`):
         - **Rule 4**: set `ended_at = now` on `livePaneRow`.
         - Match existing row for `("agy-cli", reportedSession)` (reviving old row if `/resume`!) or insert new row.
         - Key: `agy-cli:${reportedSession}`, `sessionUnknown: false`.
       - **If not verified (`"rejected"` or `"unverified"`)** (flicker):
         - Keep `livePaneRow` with `livePaneRow.agent_session` unchanged! `last_seen_at = now`, `session_unknown = 0`.
         - Key: `agy-cli:${livePaneRow.agent_session}`, `session: { product: "agy-cli", id: livePaneRow.agent_session }`, `sessionUnknown: false`.
  2. **Else if `livePaneRow` exists with `agy` kind and `livePaneRow.agent_session === null` (Q5 temporary `pane:<id>`)**:
     - Check `verdict = verifyAgySession({ candidateSession: reportedSession, currentRow: livePaneRow, paneCwd })`.
     - If `!paneWonClaim` OR `verdict === "rejected"` (e.g., `agy -p` or wrong folder):
       - Reject `reportedSession`; keep `livePaneRow` (`agent_session = null`, `session_unknown = 1`, key `pane:${paneId}`).
     - Else (accepted: `"verified"`, or `"unverified"` when store absent/row not yet flushed):
       - Check if `("agy-cli", reportedSession)` already exists in DB (`existing`):
         - If `existing` exists and is **stopped** (`ended_at !== null`): **Rule 4 / revive** — if `livePaneRow` has zero foreign references, delete or end `livePaneRow` (`ended_at = now`) and attach `existing` to `paneId` (`ended_at = null`, `session_unknown = 0`). *(Open decision §7: transfer links or end empty transient row; since transient `pane:<id>` rows rarely accumulate user links before first session detection, ending `livePaneRow` unless it has links and `existing` doesn't is safe.)*
         - Else (no `existing` row): **Q5 Re-key** `livePaneRow` in-place: `agent_session = reportedSession`, `product = "agy-cli"`, `session_unknown = 0`, `last_seen_at = now`. Key transitions `pane:${paneId}` → `agy-cli:${reportedSession}`, retaining `livePaneRow.id` and all links.
  3. **Else (`livePaneRow` absent or different kind)**:
     - If `livePaneRow` exists (different kind): **Rule 4** — set `ended_at = now` on `livePaneRow`.
     - Check `existing` by `("agy-cli", reportedSession)`:
       - If `paneWonClaim` and `existing` exists (revive from stopped/moved pane) and `verdict !== "rejected"`: attach `existing` to `paneId` (`ended_at = null`, `session_unknown = 0`).
       - Else if `paneWonClaim` and `verdict !== "rejected"`: insert new row `(product = "agy-cli", agent_session = reportedSession, pane_id = paneId, session_unknown = 0)`.
       - Else (flicker/rejected on brand-new pane): insert temporary row `(product = "agy-cli", agent_session = null, pane_id = paneId, session_unknown = 1)`, key `pane:${paneId}`.

- **Case D: Rule 3 — `reportedSession === null` (any product) OR non-`agy-cli` ambiguous loss**:
  - If `livePaneRow` exists with matching product/kind:
    - Keep `livePaneRow`. Retain `livePaneRow.agent_session` if already known (`livePaneRow.agent_session !== null`).
    - If `livePaneRow.agent_session !== null` (session temporarily omitted by `herdr`): keep key `${product}:${livePaneRow.agent_session}`, `sessionUnknown: false`.
    - Else (`livePaneRow.agent_session === null`): keep key `pane:${paneId}`, `session_unknown = 1`, `sessionUnknown: true`.
  - Else:
    - If `livePaneRow` exists (different kind): **Rule 4** — set `ended_at = now` on `livePaneRow`.
    - Insert temporary row `(product, agent_session = null, pane_id = paneId, session_unknown = 1)`, key `pane:${paneId}`, `sessionUnknown: true`.

- **Case E: Rule 4 — Unseen live `herdr` rows**:
  - After all views are processed, if `herdrOk === true`:
    - Any row with `source = 'herdr' and ended_at is null` whose `id` is not in `seenHerdr` gets `ended_at = now` (`pane_id` preserved for `stopped.paneId`).

### 4.3 Post-Reconcile View Key Finalization & `claude-subagent` `parentKey` Remapping

In `server/main.ts` (`refresh()`):
1. `collect(...)` produces raw `AgentView`s (`herdrAgentToView` initially uses `pane:<paneId>` or `${product}:${agentSession}` provisionally, and `claudeSubagents` sets `parentKey = parent.key`).
2. `reconcile` assigns final keys (`<product>:<session>` or `pane:<paneId>`) and returns `keyMap: oldKey -> finalKey`.
3. `applyRegistry` (or a small helper before `applyRegistry`) rewrites `v.key`, `v.session`, `v.sessionUnknown`, and remaps any native `v.parentKey` through `keyMap` (fixing `claude-subagent` children of `herdr` Claude panes!).
4. Stopped rows (`stoppedHerdrView(row, usedKeys)`) are appended using `usedKeys` so no stopped row collides with a live `<product>:<session>` or another legacy duplicate row.
5. `enrichAgyCliViews` reads `rows.get(a.key)?.agent_session` (using the final `a.key`!).

---

## 5. Complete Codebase Inventory (`server/`, `shared/`, `web/`, `scripts/`, `plugin/`)

### 5.1 Key Producers

| File & Symbol | Current Key Produced | Step 2 Action |
|---|---|---|
| `server/snapshot.ts` `herdrAgentToView` (L23–45) | `herdr:${a.pane_id}` | Emit provisional key (`<product>:<session>` or `pane:<pane_id>`); finalized after `reconcile` |
| `server/snapshot.ts` `STOPPED_KEY` / `stoppedHerdrView` (L48–63) | `herdr-stopped:${row.id}` | Emit `<product>:<row.agent_session>` if unique in snapshot, else fallback `herdr-stopped:${row.id}` |
| `server/sources/claudeApp.ts` `claudeRecordToView` (L37) | `claude-app:${rec.sessionId}` | Keep unchanged (Q6); add `session: { product: "claude-app", id: rec.sessionId }` |
| `server/sources/codexApp.ts` `codexRowToView` / `codexChildToView` (L47, L78) | `codex-app:${row.id}` | Keep unchanged (Q6); add `session: { product: "codex-app", id: row.id }` |
| `server/sources/agyApp.ts` `agyRowToView` (L61, L68) | `agy-app:${row.conversation_id}` | Keep unchanged (Q6); add `session: { product: "agy-app", id: row.conversation_id }` |
| `server/sources/claudeSubagents.ts` `subagentToView` (L45, L52) | `claude-subagent:${sessionId}:${agentId}` | Keep key; add `session`; ensure `parentKey` remaps when `herdr` Claude parent rekeys |
| `server/boardFlow.ts` `createSyntheticBoardTurnWorld` (L400) & `stepBriefTurnTracker` (L525) | `herdr:${SYNTHETIC_ORCH_ID}`, `herdr:${tracker.paneId}` | Internal synthetic views for `workerChanges` (which keys on `a.id`); update to `pane:...` for consistency |

### 5.2 Key Parsers, Resolvers, and Consumers in `server/` and `shared/`

| File & Symbol | How Keys Are Used | Step 2 Impact |
|---|---|---|
| `server/registry.ts` `matchExternal` (L534) | Parses `externalId = v.key.slice(v.source.length + 1)` | Unchanged; desktop/subagent keys retain `<source>:<id>` |
| `server/registry.ts` `reconcile` / `matchHerdr` (L466, L543) | Keys returned `Map<string, RegistryRow>` by `v.key` | Must key returned map by **final** view key after Rule 1–4 / Q5 rekeying |
| `server/registry.ts` `applyRegistry` (L1076–1097) | Maps `row.id -> v.key` for declared `parentKey`, validates `parentKey` in `keys` | Must run after final keys & native `parentKey` remapping |
| `server/sources/agyCli.ts` `enrichAgyCliViews` (L129–156) | Reads `rows.get(a.key)?.agent_session` | Works directly once `rows` is keyed by final `a.key` |
| `server/main.ts` `refresh()` (L158–162), `parentMap()` (L414–417), `/api/act/inbox` (L662–691), `notifyOrchestrators` (L282, L296) | Maps `v.key -> row`, `v.key -> id`, returns `agent: me.key` and `fromRef` | `/api/act/inbox` returns new `<product>:<session>` / `pane:<id>` key; all `a.id` endpoints (`/api/agents/:id/...`) unaffected |
| `server/actions.ts` `resolveAgentRef` (L43–50), `whoAmI` (L437), `ideaAction` (L309, L321), `reachOf` (L281–288) | Matches `id`, `key`, `herdr.paneId`, `codex-thread:<id>`; emits `a.key` | Accepts both `<product>:<session>`, `pane:<id>`, and raw `paneId`. *(Legacy `herdr:<paneId>` string is not an API contract, though `herdr.paneId` still resolves raw `<paneId>`.)* |
| `server/mirror.ts` `resolveParentToken` (L67), `tokenAdoptions` (L82), `desiredTokens` (L19) | Looks up `rows.get(v.key)` and `rows.get(value)` | Works automatically when `rows` uses final `v.key` |
| `server/health.ts` `refOf` (L84), `healthReport` (L465, L487–490) | Falls back to `a.key` when no `paneId` (`threads[].ref`, `problems[].agent`) | `threads[].ref` for app threads unchanged; `herdr` threads use `paneId` when available, else `<product>:<session>` |
| `server/open.ts` `openTarget` (L29–68) | Walks `byKey.get(a.parentKey)` for `claude-subagent` | Works once `subagent.parentKey` is remapped to final parent key |
| `server/codexThreads.ts` `resolveCodexThread` (L60–72) | Matches `codex-app` by `app.id` or `herdr` codex by title | Unaffected |
| `shared/tree.ts` `buildForest`, `projectTrees` | Indexes nodes by `a.key` and `a.parentKey` | Requires unique `a.key` per snapshot |
| `shared/following.ts` `findNode`, `matchingAncestors`, `workstreamBranches`, `namedGroups`, `dropSuperseded`, `nearestWorkstream` | Indexes by `a.key` and `a.parentKey`; `dropSuperseded` inspects `a.stopped`, `a.herdr?.paneId ?? a.stopped?.paneId`, `hasChildren.has(a.key)` | Works with new keys; stopped rows with `<product>:<session>` still have `a.stopped` set |
| `shared/places.ts` `placeIndex` | Caches by `a.key`, walks `byKey.get(a.parentKey)` | Works once keys are unique and `parentKey`s are consistent |

### 5.3 Web UI Consumers, URLs, and `localStorage` (`web/`)

| File & Mechanism | Key Usage | Step 2 Impact & Handling |
|---|---|---|
| `web/src/token.ts`, `web/src/api.ts` | `token.ts` uses `?token=` + `sessionStorage["am-token"]`; `api.ts` uses `agent.id` (UUID) for all routes | **No agent keys in URLs or API paths** |
| `web/src/App.tsx` `COLLAPSED_KEY = "am-collapsed"` (L65, L124, L130, L140) | `localStorage` JSON object `{ [node.agent.key]: boolean }` | Old `herdr:<pane>` entries become harmless dead keys; new toggles save under `<product>:<session>` / `pane:<id>`. Optional: prune stale `herdr:` keys on load. |
| `web/src/Following.tsx` & `web/src/subagentFold.ts` `SUBAGENT_FOLD_KEY = "am-following-subagents"` (L6, L177, L197, L445) | `localStorage` JSON array of `node.agent.key` strings for expanded subagent folds | Old `herdr:<pane>` entries cease matching once (`herdr` Claude panes move to `claude:<session>`). Safe, no crash; user re-expands once. |
| `web/src/App.tsx` `OPEN_KEY` (`"am-following-open"`), `VIEW_KEY` (`"am-view"`), `TAB_KEY` (`"am-tab"`), `SHOW_SUBAGENTS_KEY` | Workstream IDs (`ws:${w.id}`) and UI enums/booleans | Unaffected |
| `web/src/App.tsx` `editing` state (L319, L333, L457) & `dragged` (L304) | `editing` currently stores `a.key` (`editing === a.key`) | **UX improvement in Step 2**: if a user opens the panel on a `pane:<id>` row before its session ID arrives, rekeying to `<product>:<session>` would close the panel. Key `editing` by `a.id \|\| a.key` so rekeying preserves the open panel. |
| `web/src/App.tsx` `TreeRow` / `shownCount`, `Following.tsx`, `Timeline.tsx`, `Alerts.tsx` | React `key={a.key}` / `key={`blocked-${a.key}`}`, `Timeline` segment cache keyed by `a.key` (events fetched by `a.id`) | All safe and benefit from stable `<product>:<session>` keys across pane moves / stop / resume |
| `plugin/skills/agent-manager/SKILL.md` & `plugin/hooks/inbox-hook.mjs` | Use `claude-app:...`, `agy-app:...`, `codex-thread:...`, `$HERDR_PANE_ID`, and `.key` from `/api/snapshot` | Fully compatible via `resolveAgentRef` |

---

## 6. New-File Test Scenarios

Per `docs/agent-identity-plan.md`, add Step 2 tests only in **new** test files:

1. **`test/identity-reconcile.test.ts` (Reconcile Rules 1–4, Q5, Q6, legacy compatibility)**:
   - **Rule 1 pane move**: `claude` / `codex` session moves from `w1:p1` to `w2:p9` → preserves `agents.id`, `workstream_threads`, `agent_ideas` + label, `agent_tasks`, `messages`, `board_seats`, `parent_id`; `key` stays `<product>:<session>`, `pane_id` updates to `w2:p9`.
   - **Q5 temporary key & rekeying**: `herdr` pane starts with `agentSession: null` → key is `pane:w1:p1`, `sessionUnknown: true`; user attaches workstream/idea; next scan supplies `agentSession: "s1"` → rekeys in-place to `claude:s1` (or `agy-cli:s1`), `agents.id` and all links preserved, `sessionUnknown: false`.
   - **Rule 3**: session-less pane remains `pane:w1:p1` with `sessionUnknown: true`; if pane already retained `s1` and `herdr` drops `agentSession` to `null`, row retains `s1` and key stays `<product>:s1`.
   - **Rule 4**: same pane switches from `claude:c1` to `claude:c2` (or switches kind `codex` → `claude`) → `c1` gets `ended_at = now`, `c2` gets a new `agents.id` and key `claude:c2`.
   - **Same-snapshot ambiguity**: two live `codex` panes report the same `agentSession` in one `reconcile` call → existing owner (or deterministic first pane) gets `codex:<session>`, conflicting pane falls back to `pane:<paneId>` with `session_unknown = 1` without throwing `UNIQUE constraint failed`.
   - **Q6 separate rows**: `claude-app` (`cliSessionId: "s1"`), `codex-app` (`app.id: "t1"`), and `agy-app` (`app.id: "c1"`) stay distinct rows and keys from `herdr` `claude:s1`, `codex:t1`, `agy-cli:c1`.
   - **`claude-subagent` parentKey sync**: `herdr` Claude pane rekeying `pane:w6:p1` → `claude:s1` updates child subagent `parentKey` to `claude:s1`.
   - **Zero-migration legacy rows**: pre-populated `agents` DB with `product = NULL` (including duplicate legacy `(source='herdr', kind='agy', agent_session='dup')` stopped rows) opens cleanly, matches old rows, backfills `product` without constraint errors, and `stoppedHerdrView` emits unique keys (`<product>:<session>` for first, `herdr-stopped:<id>` for duplicate/null-session).

2. **`test/identity-agy-store.test.ts` (Rule 2 `agy-cli` flicker vs `/new` / `/resume`)**:
   - Temp `conversation_summaries.db` + temp `annotations/` directory.
   - Rejects `agy -p` in `os.tmpdir()` (wrong `workspace_uris`, blank title, no `.pbtxt`) → keeps pane's first session.
   - Rejects `agy -p` in the **same** `paneCwd` (matching `workspace_uris`, blank title, no `.pbtxt`, `last_user_input_step_index = -1`) → keeps pane's first session.
   - Rejects flicker to an **older** interactive conversation in the same `paneCwd` (`lastActivityAt <= baseline`).
   - Accepts real `/new` in same `paneCwd` (`title != ""` or `.pbtxt` present, `lastActivityAt > baseline`) → old row gets `ended_at`, new row created with `agy-cli:<new>`.
   - Accepts real `/resume` of a previously stopped chat once updated (`lastActivityAt > baseline`) → revives existing `agents.id`.
   - Two `agy` panes in same `paneCwd`: pane A keeps `s1`, pane B opens `s2`; pane A flickering to `s2` does not steal `s2` from pane B.
   - DB missing / unreadable → fails closed on switches (retains current session) without throwing.

3. **`test/identity-views.test.ts` (key consumers & UI helpers)**:
   - `resolveAgentRef` handles `<product>:<session>`, `pane:<id>`, raw `<paneId>`, and `id`.
   - `dropSuperseded`, `placeIndex`, `buildForest`, `mirrorPlan`, `tokenAdoptions`, and `openTarget` work end-to-end with `<product>:<session>` and `pane:<id>` keys.

---

## 7. Risks & Open Decisions

### Risks
1. **Existing test suite assertions on `herdr:<pane>`**: Multiple existing test files (`test/sources.test.ts`, `test/registry.test.ts`, `test/agySessionFlicker.test.ts`, `test/agy-cli-titles.test.ts`, `test/codexThreads.test.ts`, `test/herdr-threads.test.ts`, `test/board-unstarted-round.test.ts`, etc.) explicitly assert `key: "herdr:..."` or `.get("herdr:...")`. Because `docs/agent-identity-plan.md` Q1 specifies changing view keys in Step 2 while Build Step 2 also says "New tests only", changing `herdrAgentToView` in Step 2 will break those existing tests unless updated or gated.
2. **Codex shared-daemon `agent_session` inaccuracy**: As documented in `server/codexThreads.ts` and `server/health.ts`, `herdr`'s `agent_session` for `codex` panes can reflect another pane in the same Codex daemon. Rule 1 trusts `herdr`'s non-`agy-cli` session IDs, so two Codex panes could collide if `herdr` reports the same `agent_session` (mitigated by Pass 0 conflict fallback, though a single pane reporting a neighbor's idle thread ID remains possible until Step 5 / `codexThreads.ts` title check is integrated).
3. **`/new` or `/resume` before first prompt in `agy-cli`**: Until the user sends a turn in a newly `/new`'d or `/resume`'d `agy` session, `conversation_summaries.db` may still show `0001-01-01` / blank title (observed on `fe17a270` and `25deddf3`), delaying Rule 2 acceptance until the first prompt finishes flushing.
4. **Transient `kind: "unknown"` panes**: If `herdr` emits `kind: "unknown"` briefly during restart, matching it as a separate `pane:<id>` row and marking the prior session `ended_at` when `herdrOk === true` would flicker stop status unless `unknown` skips ending or waits one grace tick.

### Open Decisions for User / Main
1. **Existing tests vs Step 2 key change**: Should Step 2 update existing test assertions from `herdr:<pane>` to `<product>:<session>` / `pane:<pane>` (with explicit approval, as done in the advisory-board batch), or keep `AgentView.key` unchanged in Step 2 and flip keys in a dedicated sub-step?
2. **`pane:<id>` `agy-cli` initial acceptance when store row is not yet written (`"unverified"`)**: On a brand-new `agy` pane (`agent_session === null`), should Step 2 accept `herdr`'s first `agent_session` optimistically when the store row doesn't exist yet (favoring immediate enrichment, risking an initial `agy -p` grab if an `agy -p` call happens in the same 5 s startup window — though Rule 2 would later heal it), OR hold `pane:<id>` until `conversation_summaries.db` / `annotations/` confirms an interactive row in `paneCwd`?
3. **Stopped row key format (`<product>:<session>` vs `herdr-stopped:<id>`)**: Confirm whether stopped rows with a known session should emit `<product>:<session>` (continuous key across live → stopped → resumed, recommended) or keep `herdr-stopped:<id>` until Step 3/4.
4. **Transient `pane:<id>` row cleanup when a resumed `agy-cli` session matches an older stopped row**: When pane `w8:pE` starts as `pane:w8:pE` for one tick before `agent_session` resolves to an older stopped row `owner`, should Step 2 mark the empty transient `pane:w8:pE` row `ended_at = now` (matching Rule 4, leaving one transient ended row for Step 4 cleanup) or delete it if it has zero links/messages/tasks?
5. **Codex `agent_session` validation in Rule 1**: Should Step 2 apply Rule 1 directly to `codex` as written in the plan, or cross-check `codexThreads.ts` (`session_index.jsonl` title match) when available?
