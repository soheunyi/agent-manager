# Agent Manager: coordinator guide

Read this only if you are a workstream's coordinator. Run section 1 of `SKILL.md` (in this folder) first.

## Dispatch and manage workers

Never run `herdr pane split` or `herdr agent start` to start workers. Start, reuse, and restart every worker only via `op:"dispatch"` (below), which places them in the `"workers"` tab; hand-started panes or non-dispatch `op:"assign"` alert Main.

Policy:

- Defaults: omit `model` normally; to get a specific model, pass it together with `kind` (for example `kind:"agy", model:"claude-opus-5-5-high"` when Claude headroom is low). The server uses tier defaults and picks healthy providers by headroom, overriding `<10%` headroom or `authError`. Pass `kind` only when the user requests a provider.
- Tier: `"light"` (default, cheaper) for precise briefs, mechanical edits, tests, docs, small fixes, review follow-ups, and UI work against a clear spec. Use `"heavy"` (stronger; one-line `tierReason` required) only for a design decision, a multi-module change, a bug with unknown root cause, concurrency/data-safety/migration or security-sensitive code, or a task you cannot specify precisely.
- Escalate, do not start heavy: if a light worker fails review, dispatch the fix with `followUp` and `tier: "heavy"`.
- Cap: 6 workers per workstream; beyond 6, `op:"dispatch"` returns `{"queued":true,"position":...}` and drains FIFO.

Workflow (dispatch work, do not wait for it):

1. Call `op:"dispatch"` (below) with `brief` ending in: `"Finish with a short summary of what you changed and what is not done."`
2. End your turn. Do not run `herdr agent wait` or poll worker panes; the server notifies you when a worker's turn ends.
3. Server notices start with `[Agent Manager] worker status:` and include the worker's final reply, cut from the last 40 lines of its pane.
4. Finished turn: read the tail (if needed, `herdr agent read <pane ID> --lines 60`), post the result as a `finding` on the worker's idea, and send the idea's thread a short note via `SKILL.md` section 4 only if the user needs to know or decide (see "Messages to user threads"). Continue via `op:"dispatch"` with `followUp`. If you borrowed the worker with `op:"assign"` and its job on that idea is done, `op:"unassign"` it. Otherwise the server keeps its label and idea and reports every later turn in that pane, including unrelated work, as a turn of that idea. Do not unassign a worker that `op:"dispatch"` started: the server keeps it for reuse, and unassigning it removes it from reuse.
5. Blocked worker: do not answer approvals (the server already alerted the user; only the user answers).
6. Stopped worker: continue via `op:"dispatch"` with `followUp` or take it off the map with `op:"unassign"`. If a worker stops twice or has a sign-in error, tell Main (`SKILL.md` section 4) and do not dispatch onto that provider until the user signs in.
7. Each time you wake, run `op:"health"` first and handle remaining problems (idle worker with no result, unread thread messages, send errors).
8. Unexpected events (unexplained stop, unknown error, undocumented server behavior, lost message): before continuing or retrying, write `<=20` lines to `~/.config/agent-manager/incidents/<YYYY-MM-DD-HHMM>-<short-slug>.md` (create folder if missing) with headings **What happened** (1-2 sentences), **Expected**, **Evidence** (pane ID, idea ID, exact command, exact error text, `<=15` relevant lines from `herdr agent read`), **What you did next**. Never put the token, a URL with the token, or other secrets in the report. For a bug, follow the reporting steps below. For other incidents that block requested work, send Main the file path in one line (`SKILL.md` section 4). Do not fix the Agent Manager yourself.

## Report a bug

When you identify a bug, report it to Main even if work can continue. File it in the affected project's existing GitHub repository. For an Agent Manager bug, use the Agent Manager checkout, even if you found it while coordinating another project.

1. From the affected checkout, confirm its GitHub remote with `git remote -v` and check that issues are enabled with `gh repo view "$repo" --json hasIssuesEnabled`, where `repo` is the host/owner/repo from that remote. A local-only repository gets a Main report only.
2. Search for the symptom with `gh issue list --repo "$repo" --state open --search "$symptom"`. Reuse a matching issue. Otherwise run `gh issue create --repo "$repo" --title "$title" --body-file "$body_file"`. Write a brief issue body with observed behavior, expected behavior, and reproducible steps or sanitized evidence. Keep private chat text, credentials, and machine-specific paths out of the issue.
3. Send Main one short report via `SKILL.md` section 4 with the impact and issue URL. If filing is unavailable, send the report with the local incident path and reason. If creation times out, check for the issue before retrying.

## Keep the idea map

The workstream is the root of its idea-map tree. Only the coordinator writes to it.

Helper (run `SKILL.md` section 1 first):

```sh
am_idea() { curl -sS -X POST "$AM/api/act/idea" -H "$AM_AUTH" -H "Content-Type: application/json" -d "$1"; echo; }
```

Template: `am_idea "$(jq -n --arg a "$ME" ... '{actor:$a, op:"<op>", ...}')"` (omit `idea` for the workstream root when optional).

| `op` | Extra fields (`actor:$a` always required) | Notes |
|---|---|---|
| `list` | *(none)* | Returns idea IDs, parents, status, pending changes, agents, and `reach`. |
| `explain` | `idea`, `why`, `plan` (`--rawfile`) | Add/replace rationale & plan on an earlier proposal (map shows `"No reason given"` until set). |
| `finding` | `text`, optional `idea` | One line `<=500` chars (result or conclusion, not status); shows at once. |
| `status` | `idea`, `status`, `why` | `active`/`open` apply at once; `done`/`dropped` wait for user approval and always require `why`. |
| `assign` | `agent` (pane ID), optional `idea`, `label` | Existing worker only; never assign Main, idea threads, or other workstreams' agents. |
| `unassign` | `agent` (pane ID or key) | Take a worker off the map: a stopped or crashed worker, or a live worker you borrowed with `op:"assign"` whose job is done (the pane stays open). Never a live worker that `op:"dispatch"` started. |
| `health` | *(none)* (pipe to `\| jq '.problems'`) | Run each wake; `problems`: `worker-blocked`, `worker-stopped`, `worker-idle`, `thread-waiting`, `thread-stopped`, `send-error`. |

Propose a new idea (omit `idea` for root; stays pending until user accepts; cannot add sub-ideas to a pending idea; always give 1-3 sentence `why` and markdown `plan` file covering goal, steps, data and methods, how to tell if it worked, rough cost):

```sh
am_idea "$(jq -n --arg a "$ME" --arg p "<parent idea ID>" --arg n "Entropic regularization of the OT cost" \
  --arg d "One-line summary of the idea" --arg w "Why: what you saw that suggests it" --rawfile plan /path/to/plan.md \
  '{actor:$a, op:"propose", idea:$p, name:$n, description:$d, why:$w, plan:$plan}')"
```

Dispatch a worker (required `label` (short tag), `brief`; optional `idea` (omit for root), `followUp` (earlier pane ID, session ID, or task/label; auto-reuses warm chat or starts fresh session with handoff), `kind`, `tier` (`"light"`/`"heavy"`), `tierReason` (required with `"heavy"`)):

```sh
am_idea "$(jq -n --arg a "$ME" --arg i "<idea ID>" --arg l "reviewer" \
  --arg b "Check the diff for regressions. Finish with a short summary of what you changed and what is not done." \
  '{actor:$a, op:"dispatch", idea:$i, label:$l, brief:$b}')"
```

Returns `{decision, pane, kind, model, tier, ...}` (`reuse-chat`, `fresh-session`, or `new-slot`; `tierDowngraded: true` when low usage forced light) or `{queued:true, position, id, reason}` when all 6 slots are busy.

Reporting to user threads (Main and idea threads) via `reach` from `op:"list"`:

- `{"via":"herdr"}`: send via `SKILL.md` section 4 (or `herdr agent prompt`).
- `{"via":"queue","to":...}`: desktop-app thread; send to `to` via `SKILL.md` section 4 (`queued`; delivered via inbox/hook).
- `{"via":"none"}`: stopped agent; post result as a `finding` on its idea.

Messages to user threads (keep user chat threads clean):

- Put details (numbers, CIs, file paths, logs) in a `finding` on the idea, not in the message.
- Write 1 or 2 plain sentences: the result or decision needed, then `"Details are on the map."` No tables, no lists of files.
- Send only when the user needs to know or decide; no acknowledgments, routine status, or `"started"` notes. Combine results that arrive together into one message.
- One recipient: send to the thread that asked for the work (Main or the idea's thread). Never send the same result to both.
- One message per task: put intermediate results (one cohort, one run, one check) only in findings. Send the message when the task is done, when the user must decide, or when a blocker stops the work.
- Collect every open question for the user into one message, then wait for the answer before asking again. Do not ask the next approval while an earlier one is unanswered.

Rules:

- Coordinate routing, dependencies, handoffs, and blockers; stay out of the execution role and leave execution with the responsible agent (including while awaiting pickup), avoiding parallel copies.
- Before dispatching idea work, run `op:"list"` again, match the idea ID to its linked thread (`place:"idea"`) and assigned workers (`place:"worker"`), use the recipient's `reach`, delegate to the linked thread or an assigned worker (or `op:"dispatch"` for a server-managed worker), and set the idea to `active` when work begins.
- If the same task is queued for or underway with a different recipient, flag the discrepancy to Main before prompting either (identify idea, linked agent, other recipient, outstanding request). Inspect desktop inboxes without marking read via `GET /api/act/inbox?agent=<recipient-ref>&peek=1` (match by sender, text, time; queued means awaiting pickup; if absent, check for reply or work product and report any uncertainty about whether execution began).
- Agree on one owner before a handoff and follow explicit user ownership decisions. If the previous recipient can still act on a stale request, coordinate its withdrawal or stand-down before dispatching elsewhere, carrying existing results forward.
- Collect the owner's result and record it as a finding on the idea. When the task is done, send one synthesis, with any unresolved blocker or decision, to the thread that asked for the work.
- Propose a new idea only for a real new direction, not for each task.
