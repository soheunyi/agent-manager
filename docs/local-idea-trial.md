# Direct Idea workers on local workstreams

## Read the current route

In an active local workstream, linking a supported Desktop chat to an open or active Idea grants worker access automatically. Existing links are checked at startup. The service checks new links during healthy refreshes and before handling a request from a newly linked chat. No separate chat enrollment or restart is needed. Replacing or removing a link immediately invalidates the old generation. Even linking the original chat again creates a new generation.

The authenticated `GET /api/act/whoami` response and each workstream in `/api/snapshot` expose `workerRouting`. `eligibleIdeas` lists the Ideas whose linked chat can request a worker now. It does not decide who can receive a brief from Main: that needs only the current link (“Send the brief” in `plugin/skills/agent-manager/main.md`). The header’s `enrolled=yes` means the linked chat is verified for this workstream. A missing entry may reflect a pending or closed Idea, unavailable native identity, or an unavailable workstream. Check the current route before dispatch. Main, workers, child sessions and CLI sessions cannot act as a Desktop Idea owner.

## Turn on workers with one command

With the server stopped, run `node scripts/workers-on.ts "Workstream name"`, then `npm start`. With only one workstream you can omit the name. The command turns on the first workstream or adds another one. It uses the operator functions below, holds the writer lock and makes the same private backup before it opens the record of past jobs. Running it again changes nothing. It also finishes its own interrupted run.

It refuses a running server, workers left open by an earlier setup, and busy workers or undelivered results in the active profile. Turning workers off remains an operator step.

## Clear one job with an unknown outcome

If a worker disappears before its result arrives, the server marks its job `unknown` and starts no other job of that project. A job also becomes `unknown` when Herdr's answer to its prompt or the worker's final output could not be read. The server never decides by itself that the worker ended, because the work may have run. Only a person can close such a job, one at a time:

1. Restart the server once while Herdr works: Ctrl-C, then `npm start`. Leave the worker's pane open until then. The server records which workers ended, and it can still collect a result that it missed. This does not always work, so look at the job again. If it is still unknown, read what the pane shows before you close it. Then stop the server with Ctrl-C and keep Herdr running.
2. Run `node scripts/clear-unknown.ts` to list the unknown jobs, then `node scripts/clear-unknown.ts <job ID>` for a preview. Both change no job.
3. Check what the worker did: its files, branches, pull requests and messages. Read the effects in the preview. A later result is not recorded, and waiting jobs of the project can start with the server. Cancel unwanted ones first.
4. If the worker ended, run the command that the preview prints, with a short note on how you checked. Then run `npm start`.

An agent may show the preview. The decision and the note come from the user.

The command refuses a job that is queued, starting, running or finished. It also refuses while Herdr cannot be read, while the worker's session or pane still exists, while a pane of the same kind shows no session, and after any change since the preview. It never closes a pane, ends a worker or sends work. The task, the old reason and all results stay in the ledger, and a private backup is made first.

## Extend an active profile

One machine writer, one execution store and one rollback boundary cover the enrolled workstreams. Each local workstream keeps its own queues, Main notices and Idea recipients. Mounted workstreams cannot join.

With approval for activation and rollback, reconcile the queue, running workers, pending input and drafts before stopping the service. Read `inspectStoppedMode().mode` under the stopped profile. Call `trialOperator(reconcile).extend(active, member, [])` once per additional workstream. Use the returned mode for the next operation. The callback must check the new member and existing workstreams under the writer lock. Never supply an unconditional success callback.

- Supply the exact workstream UUID and project name in `workstream` and `project`.
- For new workstreams, pass an empty initial roster. The active service derives owners from user links. When recovering an interrupted transition with existing pins, reconcile the complete original roster before retrying.
- Restart with the same service settings. Verify each Main sees only its own eligible Ideas. During drain no workstream admits new requests. Account for all open attempts and delivery receipts across all members before rollback. An older server must never open an expanded profile. Complete rollback with this version first.

## Initial workstream

Dispatch needs a verified workstream, local writer and verified linked Idea chat. See [upgrade instructions](server-dispatch.md) for existing installations.

## Try it without changing your setup

With Node 24 and dependencies installed, run `node_modules/.bin/vitest run test/local-trial.test.ts test/local-idea-service.test.ts`. These tests use disposable homes and local stand-ins for Herdr and Codex. The HTTP test starts the actual server, sends a verified request, kills and restarts it twice, and checks for one prompt and one result.

## Operator sequence

Use the internal functions in `server/trialOperator.ts` on the machine holding the original profile. The operator supplies a reconciliation callback. Reconcile pending tasks, drafts and deliveries before every transition.

1. Before stopping the service, finish or explicitly cancel legacy queued work. The legacy queue is in memory. Record the empty queue and the current worker roster. Stop the service only when safe.
2. Read `inspectStoppedMode()`. With no active mode, call `operator.stage({workstream}, epoch)`. Keep the returned object. Staging blocks both startup paths.
3. Call `operator.activate(staged, [])` for a new workstream. The operator backs up the profile (including `reviews/pr-review.db` whenever present) without starting PR review automation. Restart the same service with its original configuration. The server verifies linked Desktop chats and records generations automatically. By default workers use Claude or Antigravity.
4. From the linked Idea, use the installed helper with a fresh key. For example, run `python3 -I -B ~/.agents/skills/agent-manager/idea_request.py '{"op":"dispatch","key":"sample1","label":"sample","brief":"Read the project README and summarize it.","kind":"claude"}'`. A proof marker only starts verification. Check with `python3 -I -B ~/.agents/skills/agent-manager/idea_request.py '{"op":"status","key":"sample1"}'`. Use the same key for a queued cancellation. Never repeat an uncertain start with a different key.
5. To return, finish or cancel queued work before stopping the service. Call `operator.drain(active)`. Restart in draining mode if running results still need collection. Reconcile uncertain executions, outstanding delivery claims and incomplete batches. Stop again, call `operator.rollback(draining)`, verify the mode is absent. Dispatch remains unavailable until the workstream is activated again.

After an interrupted transition, inspect the committed mode again. Use the same instance and generation. A staged trial can be rolled back directly. An active trial must drain first. The operator retains execution history and backup images under the profile's writer directory. Routine rollback uses the recorded state and never overwrites the registry with an older copy.

## Claude Desktop as the requesting Idea

Link the Claude Desktop Code chat to its Idea in the dashboard. A CLI session alone does not establish a link. On macOS the server first checks the loopback socket owner, its Claude Desktop process ancestry and the live CLI registration. The Claude process must name the same chat, either by session on its command line or, when Desktop starts it with `--args-from-env`, by exactly one host session ID in its launch environment. In the second case its start time must also match the registration. A missing or ambiguous process match fails closed. The server checks the Desktop session mapping and the matching completed Bash invocation and result. Archived chats and ambiguous hosts are ineligible. A missing verification receipt is not permission to repeat a dispatch.

Claude supports dispatch, worker status, queued cancellation and the map operations below. Use the native installed helper, for example `python3 -I -B ~/.claude/skills/agent-manager/idea_request.py --claude '{"op":"status","key":"sample1"}'`. The same literal command with `~/.agents/` in place of `~/.claude/` also works when installed. Replies use the existing inbox. The caller reads its inbox after running the helper. Worker results use the existing Desktop notice path. Keep the ordinary command and delivery paths for Codex.

## Antigravity Desktop as the requesting Idea

Run `npm run skill:install` after updating the server and plugin together. This installs the existing inbox hooks and a `run_command` completion hook. The macOS verification path was tested with Antigravity Desktop 2.41.1 in Applications. Only top-level Desktop conversations with matching native summary and transcript evidence qualify. The local app process and on-disk records are trusted. This does not defend against a compromised local account.

The server derives `agy:<conversation UUID>` from a verified linked Desktop conversation. Do not submit a roster for a new chat in an active workstream.

The installed helper uses `--agy UUID` before the single JSON argument. The authenticated loopback endpoint issues a short-lived challenge. Only the matching Desktop hook can confirm it, with the same conversation, exact command, result and native transcript. The command must be the only tool in its step. The chat can dispatch workers, inspect worker status, cancel queued work and use the map operations below. The original inbox receives replies and results, with a notice on the next model invocation. This is queue delivery, not a guarantee the user saw it. If a request is unconfirmed, inspect its original key.

## Map operations for verified Desktop Ideas

When map requests are enabled, enrolled Codex, Claude and Antigravity Desktop Ideas can use their own verified helper to record a finding (`record-finding`), propose a child (`propose-child`) or propose closing their Idea as done or dropped (`propose-status`). The server derives the author and parent Idea from the verified chat. Findings are recorded immediately. Both types of proposal wait for user approval on the map. Check the map and inbox for a missing receipt. Worker status only tracks worker requests.

The current Main of an active workstream uses the same helper for two operations of its own. `propose-idea` adds a suggestion at the top level, even when the workstream has no Idea. `move-proposal` moves a suggestion that still waits to the top level and changes only its place. The server finds the Main in the registry and requires the same native chat and command proof as for an Idea. It rechecks the Main before it writes, so a replaced Main is refused even if it was restored in between. Main cannot use Idea operations, and Idea chats cannot use these two. Receipts are kept per workstream, Main and key, so an identical retry adds nothing, also after a restart or a rejection. A suggestion that is no longer on the map is reported as missing and never recreated. `main.md` has the commands.

## Optional background Codex workers

Only for an approved active local trial, the operator can set `AM_CODEX_SECOND_WORKERS=1` at service startup. This setting alone cannot activate a trial. Other values keep Codex workers disabled and explicit Codex dispatch returns HTTP 409. Never change the server’s own `CODEX_HOME`.

`scripts/restart-server.sh` types its start command into an iTerm tab, so the caller's environment does not reach the server. To keep the setting across restarts, put the single line `AM_CODEX_SECOND_WORKERS=1` in `~/.config/agent-manager/server.env`. The script adds it to the start command and prints `codex workers: on`. `AM_CODEX_SECOND_WORKERS=0` or `=1` in the caller's environment overrides the file for one restart. Remove the line, or set it to `0`, to turn Codex workers off. The file accepts no other settings.

With the option enabled, fresh background jobs can use Codex through automatic selection or `"kind":"codex"` under the existing usage and capacity rules. The server checks the available quotas in the primary and second local homes, prepares an empty session and verifies the account before sending work. Requests cannot select accounts. The server may defer work or select a different eligible provider. Review jobs, desktop conversations and Hub routing are excluded.

To continue a completed secondary task, the same verified Idea sends a new dispatch key, the original label and the latest completed attempt ID in `followUp`. Omit `kind` or use `"kind":"codex"`. Do not pass a session, pane or account selector. The prior worker must have closed. Primary Codex continuations remain unavailable.

A continuation waits for a normal slot. The server checks the original machine, owner generation, secondary account, available quota and recorded session before opening a new shell with that session. It never starts a replacement conversation. A refusal asks the Idea how to proceed, including for quiet jobs and incomplete batches. Check status by the follow-up key before any retry. An uncertain prompt requires reconciliation.

Before disabling the option, finish or cancel queued Codex work. Restart without the setting only after verifying other work is safe. Results from already assigned jobs can still be collected using the recorded account and session. Explicitly queued Codex jobs remain held until cancellation or re-enabling. An uncertain start requires reconciliation.

## Retired PR automation

The server used to review ready PRs of this repository, test them, ask for `approve #N CODE` and merge them. Changes now follow [one procedure on GitHub](../AGENT_README.md#change-this-repository-through-a-pull-request). Do not send `review-plan`, `dispute`, `merge-request` or `deployment-request`, and do not answer an old approval code. This section is only for recovery and for a return to the automation.

**Merges that did not finish.** The server recorded its intent before each merge. A row with the state `sending` or `unknown` in `server_merges` of the review ledger means that the result is not known. Do not repeat that merge. Only the earlier release (while server PR automation is active) checks `server_merges` during `drain` and writer transfer; on this release `trialOperator.drain` and `rollback` no longer call `pr_trial.py` and do not check those rows. Compare each such row with GitHub, reading only: did the exact head land on `main`, and do the parents and tree of the merge commit match the tested merge? While the earlier automation is on, each merge pass makes this comparison and records a merge that it can prove. A pass needs at least one open PR. Otherwise the row stays, and the user decides what happens next. Settle these rows before you turn the earlier automation off.

**Returning to the earlier release.** Before restoring a pre-transition server such as `11515d86`, run the read-only check `inspectLegacyReturn()` from `server/trialOperator.ts` while the server is stopped. Direct return works only when the active profile (`instance` and `epoch`) still matches `review_trial` (`mode='server'`) in `pr-review.db`. A fresh profile with no ledger (or a `coordinator`-mode ledger) must drain and roll back on this release first, initialize the ledger if absent, and re-activate under `11515d86`. If `pr-review.db` still records an older `(instance, epoch)` in `mode='server'`, stop Return before deploying `11515d86` and escalate to the user; never overwrite live databases or hand-edit `pr-review.db`. See [Switch and return](../AGENT_README.md#switch-and-return).

**Records.** The review ledger keeps all reviews, approvals, pauses and holds. Turning the automation off deletes nothing. Do not edit the ledger by hand. An old verdict or approval does not count in the new procedure.

**Project rename.** A pinned workstream named `Agent Manager` or `Project Atlas` keeps its identity across renames between those two names without changing stored records (`server/reviewProject.ts`, `WORKSTREAMS` in `pr_review.py`). Restart the server with this code, then rename the project on its page. A project with active workers accepts only these two names, and only when no other project has one of them.

**Repository rename.** The review tools address this repository by GitHub's permanent number (`REPO_ID` in `pr_review.py`), not by its name. They keep working after a rename, also when the old name does not answer or belongs to another repository. For git and `gh pr create`, which need a name, they first ask GitHub for the current name of that number. A fork or a copy has another number and is refused. The review ledger keeps `soheunyi/agent-manager` as its key, so existing reviews, approvals, pauses and holds stay valid. The tools do not change your checkout: after a rename, set its `origin` to the new address. Old links in earlier notes and comments open only while GitHub redirects the old name.
