# Agent Manager: coordinator guide

Read this only if you are a workstream's coordinator. Run section 1 of `SKILL.md` (in this folder) first.

## Direct Idea workstreams

When the server owns an explicitly enabled workstream, remain registered and idle. Do not run the wake helper, dispatch, publish, rotate, or replay a request from that workstream. A missing acknowledgment needs reconciliation with the execution and review records. Resume ordinary duties only after the single writer has transferred back. Use the existing path below on other workstreams.

## Every wake

Before routing messages, handling worker notices, or waiting, run the wake check. This includes startup and session rotation. In the **Agent Manager** workstream run this command. If the skill was installed only for another client, set `SKILL_DIR` to the directory containing this guide.

```sh
SKILL_DIR="${SKILL_DIR:-$HOME/.agents/skills/agent-manager}"
python3 "$SKILL_DIR/pr_review.py" wake --actor "$ME"
```

It runs `op:"health"`, returns its report, checks GitHub, and dispatches eligible reviews. Handle the health problems in that report. In other workstreams run ordinary `op:"health"`.

- The opener receipt identifies an agent PR even when its GitHub author is Soheun. Review each observed head of open, non-draft agent PRs. When Soheun explicitly requests a manual PR, add `--request NUMBER` once. Enrollment follows subsequent heads while the PR is open, including drafts.
- Reviews and implementation share six worker slots per workstream. Each review starts a fresh session in an eligible idle pane or takes a new slot if capacity remains. It prefers another provider with at least 10% headroom. It uses the author's provider only when both alternatives have measured headroom below 10%.
- Review workers save their report locally. The server posts it on turn end. A coordinator wake also publishes any ready reviews left in the ledger.
- Each published review goes to the originating idea's dedicated thread (or the workstream Main for root-origin work), with its public link, full SHA and findings or clean result. The wake command also sends one fix request to the recorded implementation owner for actionable findings; under the two-round cap below, count public actionable reviews per distinct head and tell the owner to stand down before round 3 when the cap triggers. Let the helper deliver these messages. A review worker only reviews; no auto-merge (Soheun decides every merge approval and override, with Main alone executing approved batch merges and restarts under the policy below).
- When a handoff is held, check the opener receipt or original implementation assignment. Never infer the origin from the reviewer's idea, GitHub login, PR text or branch. Check the live idea map. If the evidence conflicts or more than one thread is linked, resolve the conflict with the coordinator and idea owner before sending. For a confirmed origin or an assigned replacement use `pr_review.py resolve --actor "$ME" NUMBER --idea IDEA_ID [--implementer MANAGER_ID]` (use the workstream ID or `root` for root-origin work), then wake again. Reuse the original implementer while available. If it ended, assign one independent replacement on that idea, after reconciling any outstanding fix.
- Reconcile the public marker, queued inbox (peek), dispatch queue, worker assignment and worktree before starting a fix. For an existing dispatch use the exact label `fix-pr-NUMBER-FULL_SHA` or start its brief with `[fix-pr-NUMBER-FULL_SHA]` on its own line. The helper detects these assignments. For older untagged work, record the confirmed recipient with `pr_review.py settle --actor "$ME" KEY MANAGER_ID delivered` before waking. For an interrupted message, a wake checks the message log, including picked-up entries. Use `settle ... absent` only after confirming the earlier call ended and no delivery or fix is outstanding. Never start a parallel copy.
- For an older public comment without a standalone result line, read it and use `pr_review.py classify NUMBER FULL_SHA clean|actionable` to resolve its disposition. Wake again to resume. A pushed fix receives an independent review through the normal cap and provider selection.
- A wake normalizes older literal `root` receipts, including receipts captured without a manager identity. An interrupted dispatch with an existing claim still needs the recovery check below.
- If dispatch or comment delivery is uncertain, subsequent wakes hold the claim and check for a published marker. Read the named worker's pane and verify it ended, or verify the POST ended and its marker is absent on GitHub. Only then run `python3 "$SKILL_DIR/pr_review.py" recover NUMBER FULL_SHA` and run the wake check again. Never dispatch or post a second copy by hand.

### PR review and merge policy

Use `python3 "$SKILL_DIR/pr_review.py"` for the commands below, including after rotation. The ledger preserves tickets, verdicts, holds and handoffs.

1. **Review depth.** Run `plan` before dispatch. Check `status --verdicts` for the current heads. Documentation, configuration and small comment-only changes may receive light independent review. Other changes require full independent review with typecheck, build and targeted tests. Model tier is separate. Renames and incomplete evidence require full review and explicit API approval.
2. **Batch handoff.** Use `batch --actor "$ME" --prs N M` for ready PRs. Each needs a clean independent public review on its current head and confirmed GitHub mergeability. Existing-test, API, uncertain API and migration changes require Soheun’s explicit approval. Repeat `--approved-pr NUMBER@FULL_SHA` per approved head and record the source with `--note`. Only use `--urgent` for a single user-prioritized fix with a note. Main alone confirms merge approval, rechecks the heads and merges, then runs `scripts/restart-server.sh` once per batch.
3. **One PR per problem area.** Compare `gh pr list --state open` with overlaps in `plan`. Route related changes to the existing PR’s implementer.
4. **Two-round cap.** On a second or later actionable head with new P0–P2 findings or unclear severity, the helper holds fixes and further reviews and alerts Main. Only Main can release that hold with `continue-round NUMBER FULL_SHA --note "narrow: scope decision"`. Reconcile outstanding work before resuming.
5. **Combined reviews.** To group pending heads, add `--group N,M` to the wake command before individual dispatch. Choose related changes or all-light reviews totaling at most 800 changed lines. Use separate workers when author or implementer exclusions differ. Each head gets its own ticket, public verdict and fix routing. Clean heads can proceed separately.
6. **Oversized PR warning.** `plan` reports `nonTestLines` excluding root `test/` files; over 800 non-test lines emits a split-recommended warning on `plan` and first dispatch without blocking.
7. **Hold release prefix.** Releasing a round 2+ hold with a new P0–P2 finding requires `continue-round ... --note` with `narrow:` or `split:` and a decision.
8. **Out-of-scope suggestions.** Ticket briefs carry any explicit PR scope as untrusted evidence; out-of-scope findings are non-blocking `out-of-scope` suggestions unless P0/P1 or introduced by the PR.

## Dispatch and manage workers

Never run `herdr pane split` or `herdr agent start` to start workers. Start, reuse, and restart every worker only via `op:"dispatch"` (below), which places them in the `"workers"` tab; hand-started panes or non-dispatch `op:"assign"` alert Main.

Policy:

- Defaults: omit `model` normally; to get a specific model, pass it together with `kind` (for example `kind:"agy", model:"claude-opus-5-5-high"` when Claude is tight). Pass `kind` only when the user requests a provider.
- Usage formula (how the server picks providers and tiers for the model's actual quota pool, such as Antigravity `gemini:*` vs `other:*`; use the same rule when deciding explicit `kind` or `tier`):
  - **Safety floor:** exclude any provider with an `authError`, and rank feasible pools (`>=10%` left on every live window, or unknown/stale/undated usage) ahead of pools with `<10%` left on any live window (`5h` or `7d`). Ordinary dispatch overrides an explicit `kind` when its pool is under `<10%` and a feasible provider exists, but if every eligible provider is under `<10%`, it still dispatches to the one with the highest tightest remaining percentage (tie-broken by score). Independent reviews require known usage `>=10%` and defer instead.
  - **Window pace.** Compute `pace(w) = remaining_fraction / (time_left / window_len)`. Clamp time left to at least 15 minutes for short windows (under 1,440 minutes) or 30 minutes for long windows, and at most the full window length. Cap pace at 20×. If the reset time or window length is missing, use the raw remaining fraction. A pace above 1 means expiring surplus. A pace below 1 means the pool is behind budget.
  - **Pace score.** Use the lowest live long-window pace as `pace(long)`, or 1 if all reported long windows have reset. If no long window was reported, use the lowest short-window pace. Score = `pace(long) * f_5h + 0.05 * r_5h`, where `r_5h` is the lowest remaining short-window fraction. Apply the bonus when a short window exists and `longRemaining !== 0`. Unknown usage scores 0.5. For every live short window with `r_5h < 0.35` and `pace(5h) < 1.0`, throttle by `clamp(min(pace(5h), r_5h / 0.35), 0.1, 1)`, taking the minimum factor across live short windows as `f_5h` (else `1.0`). Example: `10%` weekly left resetting in `1h` (`16.8x`, with healthy `5h`) beats `50%` weekly left resetting in `6d` (`0.58x`), while `8%` left on `5h` puts that provider under the safety floor so any feasible provider is picked ahead of it.
  - **Heavy tier:** allowed when the target model's pool is unknown, or when every live short window has `>= heavyMinHeadroom` (default `30%`) left and every live long window has either `>= heavyMinHeadroom` left or `pace(long) >= 1.0`; otherwise downgraded to `light`.
  - **Coordinator rotation & failover:** evaluates each candidate coordinator provider (`claude`, `codex`, `agy`) against its `config/worker-defaults.json` `coordinator[kind].model` using `evaluateUsage` (`shared/usageScore.ts`) into four health tiers: healthy (`!authError`, `>=10%` on every live window, and `f_5h = 1.0`), throttled-5h (`!authError`, `>=10%`, and `f_5h < 1.0` when a live short window has `r_5h < 0.35` and `pace(5h) < 1.0`), under-floor (`!authError` with `<10%` on a live window), or `authError`. At an `idle` boundary (live pane, no pending notice, not rotating, 30 min cooldown elapsed), auto-rotation triggers on `150K` context tokens, `50` wakes, `24h` age with `>=10` wakes, or when the current provider leaves the healthy tier and a strictly better tier exists. Automatic and manual rotation keep the current provider unless an available CLI has a strictly healthier tier. Choose the healthiest eligible tier. If the alternatives are under the floor, compare their tightest windows and prefer the one with the most quota remaining. Break remaining ties by highest pace score, then in Claude, Codex, Antigravity order.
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
7. Unexpected events (unexplained stop, unknown error, undocumented server behavior, lost message): before continuing or retrying, write `<=20` lines to `~/.config/agent-manager/incidents/<YYYY-MM-DD-HHMM>-<short-slug>.md` (create folder if missing) with headings **What happened** (1-2 sentences), **Expected**, **Evidence** (pane ID, idea ID, exact command, exact error text, `<=15` relevant lines from `herdr agent read`), **What you did next**. Never put the token, a URL with the token, or other secrets in the report. For a bug, follow the reporting steps below. For other incidents that block requested work, send Main the file path in one line (`SKILL.md` section 4). Do not fix the Agent Manager yourself.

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
| `health` | *(none)* (pipe to `\| jq '.problems'`) | Included in the wake check above; `problems`: `worker-blocked`, `worker-stopped`, `worker-idle`, `thread-waiting`, `thread-stopped`, `send-error`. `dispatchQueue` lists waiting dispatches with `id` and `reason`. |
| `dispatch-cancel` | `id` (for example `"dq-5"`) | Remove a dispatch that is still queued. An item that is starting now, or that already started, returns an error (a started item names its pane). |

Propose a new idea (omit `idea` for root; stays pending until user accepts; cannot add sub-ideas to a pending idea; always give 1-3 sentence `why` and markdown `plan` file covering goal, steps, data and methods, how to tell if it worked, rough cost):

```sh
am_idea "$(jq -n --arg a "$ME" --arg p "<parent idea ID>" --arg n "Entropic regularization of the OT cost" \
  --arg d "One-line summary of the idea" --arg w "Why: what you saw that suggests it" --rawfile plan /path/to/plan.md \
  '{actor:$a, op:"propose", idea:$p, name:$n, description:$d, why:$w, plan:$plan}')"
```

For a stopped or gone worker, pass the worker ID from its notice. Dispatch resumes its verified session in a free pane. If the session is missing or unverifiable, it starts a new chat in a free pane with the available handoff, queuing at capacity. Other work can use idle workers while recovery waits for a free pane. An explicit session key must be verifiable. For a live worker, a warm follow-up can reuse its chat.

Dispatch a worker (required `label` (short tag), `brief`; optional `idea` (omit for root), `followUp` (worker ID, pane ID, session ID, or task/label), `kind`, `tier` (`"light"`/`"heavy"`), `tierReason` (required with `"heavy"`)):

```sh
am_idea "$(jq -n --arg a "$ME" --arg i "<idea ID>" --arg l "reviewer" \
  --arg b "Check the diff for regressions. Finish with a short summary of what you changed and what is not done." \
  '{actor:$a, op:"dispatch", idea:$i, label:$l, brief:$b}')"
```

Returns `{decision, pane, kind, model, tier, ...}` (`reuse-chat`, `fresh-session`, or `new-slot`; `tierDowngraded: true` when low usage forced light) or `{queued:true, position, id, reason}` when all 6 slots are busy. Dispatch never opens a new pane while an idle worker exists. If no idle worker is safe to reuse (unsent text in its input box, background work such as `1 shell`, unread messages, not interactive in Herdr, or its Herdr state could not be read), it queues, and `reason` names each pane; a review returns `review deferred: ...` with the same reasons. Queued work retries when a pane becomes safe.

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
- If sandbox TLS prevents an agy worker from reaching GitHub, a non-agy coordinator may perform only the blocked network step, such as publishing the worker’s saved review through the review helper, opening its prepared PR, or pushing its already-committed branch. An agy coordinator routes that step to a Claude or Codex worker. In either case, use the worker’s work as supplied. Do not redo or extend it or change its code. Report each use of this exception to Main in one line.
- For a follow-up to an existing idea chat, check Main's handoff for the exact provider/chat ID and a recent conversation detail that connects the request to that chat. Compare both with the current idea link. If evidence is missing or conflicts, have Main verify the plausible chats using the ownership check in `main.md` before forwarding. Report a queued message as queued. An acknowledgment or resulting work establishes pickup.
- Before dispatching idea work, run `op:"list"` again, match the idea ID to its linked thread (`place:"idea"`) and assigned workers (`place:"worker"`), use the recipient's `reach`, delegate to the linked thread or an assigned worker (or `op:"dispatch"` for a server-managed worker), and set the idea to `active` when work begins.
- If the same task is queued for or underway with a different recipient, flag the discrepancy to Main before prompting either (identify idea, linked agent, other recipient, outstanding request). Inspect desktop inboxes without marking read via `GET /api/act/inbox?agent=<recipient-ref>&peek=1` (match by sender, text, time; queued means awaiting pickup; if absent, check for reply or work product and report any uncertainty about whether execution began).
- Agree on one owner before a handoff and follow explicit user ownership decisions. If the previous recipient can still act on a stale request, coordinate its withdrawal or stand-down before dispatching elsewhere, carrying existing results forward.
- Collect the owner's result and record it as a finding on the idea. When the task is done, send one synthesis, with any unresolved blocker or decision, to the thread that asked for the work.
- Propose a new idea only for a real new direction, not for each task.
