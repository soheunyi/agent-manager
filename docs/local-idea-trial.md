# Direct Idea workers on local workstreams

## Read the current route

In an active local workstream, linking a supported Desktop chat to an open or active Idea grants worker access automatically. Existing links are checked at startup. The service checks new links during healthy refreshes and before handling a request from a newly linked chat. No separate chat enrollment or restart is needed. Replacing or removing a link immediately invalidates the old generation. Even linking the original chat again creates a new generation.

The authenticated `GET /api/act/whoami` response and each workstream in `/api/snapshot` expose `workerRouting`. Main matches the responsible Idea to its current agent ID in `eligibleIdeas`. The header’s `enrolled=yes` means the linked chat is verified for this workstream. A missing entry may reflect a pending or closed Idea, unavailable native identity, or an unavailable workstream. Check the current route before dispatch. Main, workers, child sessions and CLI sessions cannot act as a Desktop Idea owner.

## Turn on workers with one command

With the server stopped, run `node scripts/workers-on.ts "Workstream name"`, then `npm start`. With only one workstream you can omit the name. The command turns on the first workstream or adds another one. It uses the operator functions below, holds the writer lock and makes the same private backup before it opens the record of past jobs. Running it again changes nothing. It also finishes its own interrupted run.

It refuses a running server, workers left open by an earlier setup, busy workers or undelivered results in the active profile, and any change to a setup that includes the Agent Manager workstream, which also owns PR review. Use the sections below for those cases. Turning workers off also remains an operator step.

## Extend an active profile

One machine writer, one execution store and one rollback boundary cover the enrolled workstreams. Only the original Agent Manager workstream owns PR review. Other local workstreams keep their own queues, Main notices and Idea recipients. Mounted workstreams cannot join.

With approval for activation and rollback, reconcile the queue, running workers, pending input, review state and drafts before stopping the service. Read `inspectStoppedMode().mode` under the stopped profile. Call `trialOperator(reconcile).extend(active, member, [])` once per additional workstream. Use the returned mode for the next operation. The callback must check the new member and existing workstreams under the writer lock. Never supply an unconditional success callback.

- Supply the exact workstream UUID and project name in `workstream` and `project`.
- For new workstreams, pass an empty initial roster. The active service derives owners from user links. When recovering an interrupted transition with existing pins, reconcile the complete original roster before retrying.
- Restart with the same service settings. Verify each Main sees only its own eligible Ideas. During drain no workstream admits new requests. Account for all open attempts and delivery receipts across all members before rollback. An older server must never open an expanded profile. Complete rollback with this version first.

## Initial workstream

Dispatch needs a verified workstream, local writer and verified linked Idea chat. See [upgrade instructions](server-dispatch.md) for existing installations.

## Try it without changing your setup

With Node 24 and dependencies installed, run `node_modules/.bin/vitest run test/local-trial.test.ts test/local-idea-service.test.ts`. These tests use disposable homes and local stand-ins for Herdr and Codex. The HTTP test starts the actual server, sends a verified request, kills and restarts it twice, and checks for one prompt and one result.

## Operator sequence

Use the internal functions in `server/trialOperator.ts` on the machine holding the original profile. The operator supplies a reconciliation callback. Reconcile pending tasks, drafts, deliveries and review activity before every transition.

1. Before stopping the service, finish or explicitly cancel legacy queued work. The legacy queue is in memory. Record the empty queue, the current worker roster and all open review tickets. Stop the service only when safe.
2. Read `inspectStoppedMode()`. With no active mode, call `operator.stage({workstream}, epoch)`. Keep the returned object. Staging blocks both startup paths.
3. Call `operator.activate(staged, [])` for a new workstream. The operator backs up the profile and transfers review responsibility only for Agent Manager. Restart the same service with its original configuration. The server verifies linked Desktop chats and records generations automatically. By default workers use Claude or Antigravity. Reviewers always use those providers.
4. From the linked Idea, use the installed helper with a fresh key. For example, run `python3 -I -B ~/.agents/skills/agent-manager/idea_request.py '{"op":"dispatch","key":"sample1","label":"sample","brief":"Read the project README and summarize it.","kind":"claude"}'`. A proof marker only starts verification. Check with `python3 -I -B ~/.agents/skills/agent-manager/idea_request.py '{"op":"status","key":"sample1"}'`. Use the same key for a queued cancellation. Never repeat an uncertain start with a different key.
5. To return, finish or cancel queued work before stopping the service. Call `operator.drain(active)`. Outstanding review assignments, postings, deliveries or second opinions block this step. If refused, verify that the mode is still active and restart in that mode to reconcile them with the current writer. Retry drain only after settlement. Restart in draining mode if running results still need collection. Reconcile uncertain executions, outstanding delivery claims, incomplete batches and unresolved review activity. Stop again, call `operator.rollback(draining)`, verify the mode is absent. Dispatch remains unavailable until the workstream is activated again.

After an interrupted transition, inspect the committed mode again. Use the same instance and generation. A staged trial can be rolled back directly. An active trial must drain first. The operator retains execution history and backup images under the profile's writer directory. Routine rollback uses the recorded state and never overwrites the registry with an older copy.

## Claude Desktop as the requesting Idea

Link the Claude Desktop Code chat to its Idea in the dashboard. A CLI session alone does not establish a link. On macOS the server first checks the loopback socket owner, its Claude Desktop process ancestry and the live CLI registration. The Claude process must name the same chat, either by session on its command line or, when Desktop starts it with `--args-from-env`, by exactly one host session ID in its launch environment. In the second case its start time must also match the registration. A missing or ambiguous process match fails closed. The server checks the Desktop session mapping and the matching completed Bash invocation and result. Archived chats and ambiguous hosts are ineligible. A missing verification receipt is not permission to repeat a dispatch.

Claude supports review planning, dispatch, worker status, queued cancellation and the map operations below. Use the native installed helper, for example `python3 -I -B ~/.claude/skills/agent-manager/idea_request.py --claude '{"op":"status","key":"sample1"}'`. The same literal command with `~/.agents/` in place of `~/.claude/` also works when installed. Replies use the existing inbox. The caller reads its inbox after running the helper. Worker results use the existing Desktop notice path. Keep the ordinary command and delivery paths for Codex.

## Antigravity Desktop as the requesting Idea

Run `npm run skill:install` after updating the server and plugin together. This installs the existing inbox hooks and a `run_command` completion hook. The macOS verification path was tested with Antigravity Desktop 2.41.1 in Applications. Only top-level Desktop conversations with matching native summary and transcript evidence qualify. The local app process and on-disk records are trusted. This does not defend against a compromised local account.

The server derives `agy:<conversation UUID>` from a verified linked Desktop conversation. Do not submit a roster for a new chat in an active workstream.

The installed helper uses `--agy UUID` before the single JSON argument. The authenticated loopback endpoint issues a short-lived challenge. Only the matching Desktop hook can confirm it, with the same conversation, exact command, result and native transcript. The command must be the only tool in its step. The chat can plan reviews, dispatch workers, inspect worker status, cancel queued work and use the map operations below. The original inbox receives replies and results, with a notice on the next model invocation. This is queue delivery, not a guarantee the user saw it. If a request is unconfirmed, inspect its original key.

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

## Review requests in the Agent Manager workstream

Use the same helper in the owning Idea with a unique key, numeric `pr`, full 40-character lowercase `head`, and one of these operations.

- `review-plan` sets independent review depth and requested tier on the draft. See [policy and migration](server-dispatch.md).
- `dispute` requests one more independent reviewer on the reviewed head. Repeat the same command to check for the saved opinion or retry a capacity deferral. A clean second verdict sends the disagreement to Main. It never overrides the first verdict or releases a hold.
- `merge-request` checks a ready PR or schedules another integration check after a failure. It does not approve a PR or wake Main. `deployment-request` remains a separate project-level decision after merge.

**Project rename.** The project that reviews pull requests can be named `Agent Manager` or `Project Atlas` (`server/reviewProject.ts`, `WORKSTREAMS` in `pr_review.py`). The pinned workstream id decides which project it is, and a rename changes no stored record. Restart the server with this code, then rename the project on its page. A project with active workers accepts only these two names, and only when no other project has one of them. If another project gets one of the two names later, reviews stop until you rename or remove it.

## Automatic merges

The active Agent Manager review writer processes same-repository ready PRs against main with a recorded agent opener, an enrolled originating Idea and a routed clean independent review. A draft stays out of the queue. For a review without merge, keep it in draft and use the existing explicit review procedure. Manual and root-origin exceptions remain outside this queue. Do not run a competing merge agent. The server never deploys the result automatically.

A clean PR merges without a question. The server asks only when a PR can change or delete stored data, changes the review or approval rules, or has code that GitHub does not show in full (`plugin/skills/agent-manager/pr_approval.py`). It then sends the owning Idea a `pr-merge` message with the PR, full head, reason and random code. Reply in that chat, or in the current Main chat of the same workstream, with exactly one line.

To approve:

```text
approve #NUMBER CODE
```

To decline:

```text
decline #NUMBER CODE
```

The older Korean words `승인` and `거절` are still accepted. A user message typed in one of these two Codex, Claude or Antigravity Desktop conversations is required. A forwarded message, tool output, server receipt or an approval written by an agent cannot substitute. Agent Manager does not type an answer line into a Codex chat, because Codex would log it as the user's own text. The local app and native records are trusted. A new chat generation or observed head change requires a fresh decision. Rechecks of the same protected head reuse its decision.

- **Conflicting answers:** within one chat, the last answer counts. Between the two chats, a decline wins in either order. The server reads both chats again just before it sends the merge, so a decline typed during the integration check still stops it. A recorded decline is final for that head.
- **Which Main counts:** the server takes the current Main from its registry and checks it before and after it reads the answer. A missing or unverified Main never blocks an answer in the Idea chat.
- **Earlier codes:** `registry.db` stores a random ID for the current link to Main (`main_bindings`). Database triggers replace it whenever that link changes, also while the server is off. Each code records the ID it was issued for, and Main can answer only while the ID is the same. A restart therefore keeps the code valid.
- **New codes:** when another verified Main leads, or the code comes from before this rule, the server first reads both chats. Without an answer it issues one new code, sends it to both chats and retires the old one. A decline typed in the previous Main but not yet read no longer counts, so repeat it with the new code. While no Main is verified, the old code stays valid in the Idea chat.
- **After a decline:** the server does not ask again for the same commit, also after a change of owner or Main, or after the PR was a draft.

**Repository rename.** The review tools address this repository by GitHub's permanent number (`REPO_ID` in `pr_review.py`), not by its name. They keep working after a rename, also when the old name does not answer or belongs to another repository. For git and `gh pr create`, which need a name, they first ask GitHub for the current name of that number. A fork or a copy has another number and is refused. The review ledger keeps `soheunyi/agent-manager` as its key, so existing reviews, approvals, pauses and holds stay valid. The tools do not change your checkout: after a rename, set its `origin` to the new address. Old links in earlier notes and comments open only while GitHub redirects the old name.

The private runner serializes integrations outside the review ledger lock. It fetches the GitHub test merge, matches both parents and runs typecheck, build, Vitest, standalone Python suites and an authenticated startup check with a temporary home. The runner requires macOS, sandbox-exec, a matching dependency installation and read access to the repository over SSH. Main remains idle. Failed checks go back to the Idea. When a dependency update needs separate integration, keep the PR on hold until the runner has the corresponding approved dependencies.

Before writing, the server rechecks the local writer, ownership, current head and base, publication, pause and round holds, review depth and public comment digest. It records the write intent before calling GitHub with the exact head. GitHub pins the head but cannot atomically pin the base in that request. Check the returned parents and tree against the tested merge. If another writer races, the reply is lost or the process exits during a write, do not blindly retry. Outstanding `sending` and `unknown` writes block drain, writer transfer for the affected PR. Each later merge pass checks them against GitHub, reading only. It records the merge when GitHub shows the exact head merged into main and the result was tested, either as recorded or as part of the base of a later server merge. Otherwise the row stays outstanding. A pass needs at least one open PR. For a row that stays, inspect `server_merges` in the review ledger and the remote merge commit. Reconcile project-level exceptions before further action. A currently held PR stays held until the existing authorized release.
