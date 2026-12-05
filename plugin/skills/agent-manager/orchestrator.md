# Agent Manager: orchestrator sections

Read this only if you are a workstream's orchestrator. Run section 1 of SKILL.md (in this folder) first. Section numbers match SKILL.md.

## 3. Dispatch and manage workers (orchestrator only)

Never run `herdr pane split` or `herdr agent start` to start workers. Start, reuse, and restart every worker only via `op:"dispatch"` (section 7), which places them in the `"workers"` tab; hand-started panes or non-dispatch `op:"assign"` alert Main.

State intent only when calling `op:"dispatch"`:

- Fields: required `brief` and `label` (short tag); optional `idea` (omit for workstream root), `followUp` (earlier pane ID, session ID, or task/label; omit for new tasks; automatically reuses a warm chat or starts a fresh session with handoff), and `kind` (pass only when the user requests a provider).
- Defaults: omit `model` (the server uses tier defaults and returns `modelIgnored` if set). The server picks healthy providers by headroom, overriding `<10%` headroom or `authError`.
- Tier: `tier` is `"light"` (default, cheaper) or `"heavy"` (stronger). Use `"heavy"` only for: a design decision or a change across several modules; a bug with an unknown root cause; concurrency, data-safety, or migration code; security-sensitive code; or a task you cannot specify precisely in the brief. Use `"light"` for: a precise brief, mechanical edits, tests, docs, small fixes, review follow-ups, and UI work against a clear spec. With `"heavy"`, one-line `tierReason` is required. The reply shows applied `tier` (`tierDowngraded: true` when low usage forced light).
- Escalate, do not start heavy: if a light worker's result fails your review, dispatch the fix with `followUp` and `tier: "heavy"`.
- Cap: 6 workers per workstream; beyond 6, `op:"dispatch"` returns `{"queued":true,"position":...}` and drains FIFO.

Dispatch work. Do not wait for it:

1. Call `op:"dispatch"` (section 7) with `brief` ending in: `"Finish with a short summary of what you changed and what is not done."`
2. End your turn. Do not run `herdr agent wait` or poll worker panes; the server notifies you when a worker's turn ends.
3. Server notices start with `[Agent Manager] worker status:` and include the last 40 lines of the worker's pane.
4. Finished turn: read the tail (if needed, `herdr agent read <pane ID> --lines 60`), post the result as a finding on the worker's idea (section 7), and send the idea's thread a short note via section 4 only if the user needs to know or decide something (see "Messages to user threads" in section 7). Continue via `op:"dispatch"` with `followUp`.
5. Blocked worker: do not answer approvals (the server already alerted the user; only the user answers).
6. Stopped worker: continue via `op:"dispatch"` with `followUp` or take it off the map with `op:"unassign"`. If a worker stops twice or has a sign-in error, tell Main (section 4) and do not dispatch onto that provider until the user signs in.
7. Each time you wake, run `op:"health"` first and handle remaining problems (idle worker with no result, unread thread messages, send errors).
8. Unexpected events (unexplained stop, unknown error, undocumented server behavior, lost message): before continuing or retrying, write `<=20` lines to `~/.config/agent-manager/incidents/<YYYY-MM-DD-HHMM>-<short-slug>.md` (create folder if missing) with headings **What happened** (1-2 sentences), **Expected**, **Evidence** (pane ID, idea ID, exact command, exact error text, `<=15` relevant lines from `herdr agent read`), **What you did next**. Do not put the token, a URL with the token, or other secrets in the report. Send the file path to Main in one line (section 4), and do not fix the Agent Manager yourself.

## 7. Orchestrator: keep the idea map

The workstream is the root of its idea-map tree. Only the orchestrator writes to it.

Helper (run section 1 first):

```sh
am_idea() { curl -sS -X POST "$AM/api/act/idea" -H "$AM_AUTH" -H "Content-Type: application/json" -d "$1"; echo; }
```

- List map (idea IDs, parents, status, pending changes, agents and `reach`):

  ```sh
  am_idea "$(jq -n --arg a "$ME" '{actor:$a, op:"list"}')"
  ```

- Propose a new idea (omit `idea` for root; stays pending until user accepts; cannot add sub-ideas to a pending idea). Always give `why` (1-3 sentences on why it is worth the user's time) and markdown `plan` from a file (goal, steps, data and methods, how to tell if it worked, rough cost):

  ```sh
  am_idea "$(jq -n --arg a "$ME" --arg p "<parent idea ID>" --arg n "Entropic regularization of the OT cost" \
    --arg d "One-line summary of the idea" --arg w "Why: what you saw that suggests it" --rawfile plan /path/to/plan.md \
    '{actor:$a, op:"propose", idea:$p, name:$n, description:$d, why:$w, plan:$plan}')"
  ```

- Add or replace `why` and `plan` on an earlier proposal (the map shows `"No reason given"` until you do):

  ```sh
  am_idea "$(jq -n --arg a "$ME" --arg i "<idea ID>" --arg w "Why: ..." --rawfile plan /path/to/plan.md '{actor:$a, op:"explain", idea:$i, why:$w, plan:$plan}')"
  ```

- Post a finding (one line `<=500` chars: result or conclusion, not status; omit `idea` for root; shows at once):

  ```sh
  am_idea "$(jq -n --arg a "$ME" --arg i "<idea ID>" --arg t "Lineage-aware cost lowers error by 12% on dataset X" '{actor:$a, op:"finding", idea:$i, text:$t}')"
  ```

- Change status (`active` and `open` apply at once; `done` and `dropped` wait for user approval and always require `why`):

  ```sh
  am_idea "$(jq -n --arg a "$ME" --arg i "<idea ID>" --arg w "The 3-dataset comparison is complete: lineage cost wins on 2 of 3" '{actor:$a, op:"status", idea:$i, status:"done", why:$w}')"
  ```

- Dispatch a worker (omit `idea` for root; see section 3 for `followUp`, `tier`, and defaults):

  ```sh
  am_idea "$(jq -n --arg a "$ME" --arg i "<idea ID>" --arg l "reviewer" --arg b "Check the diff for regressions. Finish with a short summary of what you changed and what is not done." \
    '{actor:$a, op:"dispatch", idea:$i, label:$l, brief:$b}')"
  ```

  To escalate a continuation, add `followUp:$f, tier:"heavy", tierReason:$r` (`tierReason` is required with `"heavy"`). Returns `{decision, pane, kind, model, tier, ...}` (`reuse-chat`, `fresh-session`, or `new-slot`; `tierDowngraded: true` when low usage forced light) or `{queued:true, position, id, reason}` when all 6 slots are busy.

- Assign an existing worker to an idea with optional `label` (omit `idea` for root; never assign Main, idea threads, or other workstreams' agents):

  ```sh
  am_idea "$(jq -n --arg a "$ME" --arg w "<agent pane ID>" --arg i "<idea ID>" --arg l "reviewer" '{actor:$a, op:"assign", agent:$w, idea:$i, label:$l}')"
  ```

- Check workstream health (run each wake) for states and `problems` (`worker-blocked`, `worker-stopped`, `worker-idle`, `thread-waiting`, `thread-stopped`, `send-error`):

  ```sh
  am_idea "$(jq -n --arg a "$ME" '{actor:$a, op:"health"}')" | jq '.problems'
  ```

- Take a worker off the map (for example stopped or crashed):

  ```sh
  am_idea "$(jq -n --arg a "$ME" --arg w "<agent pane ID or key>" '{actor:$a, op:"unassign", agent:$w}')"
  ```

Reporting to user threads (Main and idea threads) via `reach` from `op:"list"`:

- `{"via":"herdr"}`: send via section 4 (or `herdr agent prompt`).
- `{"via":"queue","to":...}`: desktop-app thread; send to `to` via section 4 (`queued`; delivered automatically via inbox/hook).
- `{"via":"none"}`: stopped agent; post result as a finding on its idea.

Messages to user threads (the user wants their chat threads clean):

- Put details (numbers, CIs, file paths, logs) in a `finding` on the idea (section 7), not in the message.
- Write 1 or 2 plain sentences: the result or decision needed, then `"Details are on the map."` No tables, no lists of files.
- Send only when the user needs to know or decide; no acknowledgments, routine status, or `"started"` notes. Combine results that arrive together into one message.

Rules:

- Coordinate routing, dependencies, handoffs, and blockers; stay out of the execution role and leave execution with the responsible agent (including while awaiting pickup), avoiding parallel copies.
- Before dispatching idea work, run `op:"list"` again, match the idea ID to its linked thread (`place:"idea"`) and assigned workers (`place:"worker"`), use the current recipient's `reach`, delegate to the linked thread or an assigned worker (or `op:"dispatch"` when work needs a server-managed worker), and set the idea to `active` when work begins.
- If the same task is queued for or underway with a different recipient, flag the discrepancy to Main before prompting either (identify idea, linked agent, other recipient, outstanding request). Inspect desktop inboxes without marking read via `GET /api/act/inbox?agent=<recipient-ref>&peek=1` (match by sender, text, time; a queued request awaits pickup; if absent, check for reply or work product and report any uncertainty about whether execution began).
- Agree on one owner before a handoff and follow explicit user ownership decisions. If the previous recipient can still act on a stale request, coordinate its withdrawal or stand-down before dispatching elsewhere, carrying existing results forward.
- Collect the owner's result, record the finding on the idea, and send Main a synthesis with any unresolved blocker or decision.
- Propose a new idea only for a real new direction, not for each task.
