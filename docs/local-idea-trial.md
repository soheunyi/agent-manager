# Direct Idea workers on local workstreams

## Read the current route

The authenticated `GET /api/act/whoami` response and each workstream in `/api/snapshot` expose `workerRouting`. Main matches the responsible Idea to its agent ID in `eligibleIdeas` and sends that agent a single brief. Only its enrolled primary Codex Desktop, Claude Desktop Code or Antigravity Desktop chat can submit a verified command. The compact header shows the mode, state, eligible count and the current chat’s enrollment. A missing coordinator pane alone cannot distinguish a stopped legacy coordinator from server dispatch.

## Extend an active profile

One machine writer, one execution store and one rollback boundary cover the enrolled workstreams. Only the original Agent Manager workstream owns PR review. Other local workstreams keep their own queues, Main notices and Idea recipients. Mounted workstreams cannot join.

With approval for activation and rollback, reconcile the queue, running workers, pending input, review state and drafts before stopping the service. Read `inspectStoppedMode().mode` under the stopped profile. Call `trialOperator(reconcile).extend(active, member, owners)` once per additional workstream. Use the returned mode for the next operation. The callback must check the new member and existing workstreams under the writer lock. Never supply an unconditional success callback.

- Supply the exact workstream UUID and project name in `workstream` and `project`. For a stopped coordinator, set `coordinator`, `session`, `pane` and `ended` to the recorded ID, session, pane and positive exit timestamp. Verify absence in fresh Herdr inventory. Only when the registration itself is absent may all four values be null.
- Supply each selected user-linked primary Codex Desktop, Claude Desktop Code or Antigravity Desktop chat as `{workstream, idea, agent, threadId}`. Enrollment is explicit. Dashboard links alone confer no worker authority. If interrupted, inspect the committed mode before retrying the same roster.
- Restart with the same service settings. Verify each Main sees only its own eligible Ideas. During drain no workstream admits new requests. Account for all open attempts and delivery receipts across all members before rollback. An older server must never open an expanded profile. Complete rollback with this version first.

## Initial workstream

The normal service uses the registered coordinator. A trial keeps that coordinator registered and idle. Initial activation does not mount a Hub or migrate identities. Read the automatic merge policy below before enabling the Agent Manager review writer. Obtain the user's approval for both activation and rollback before running on a real profile.

## Try it without changing your setup

With Node 24 and dependencies installed, run `node_modules/.bin/vitest run test/local-trial.test.ts test/local-idea-service.test.ts`. These tests use disposable homes and local stand-ins for Herdr and Codex. The HTTP test starts the actual server, sends a verified request, kills and restarts it twice, and checks for one prompt and one result.

## Operator sequence

Use the internal functions in `server/trialOperator.ts` on the machine holding the original profile. The operator supplies a reconciliation callback. The callback must verify the exact coordinator session and pane are idle, free of drafts and pending input, that prior dispatch and review activity is accounted for and that no unrelated work would be interrupted. Never use the test callback on a real profile.

If the user already stopped the registered coordinator, verify its exact recorded exit time and the absence of its pane and session in fresh Herdr inventory before both steps. Supply that same positive `ended_at` value as the third argument to both `stage` and `activate`. Keep the original registration and reconcile the prior queue and all work as above. On a changed identity, a new exit or a live alias, stop and reconcile. Rollback returns the writer without starting a coordinator.

1. Before stopping the service, finish or explicitly cancel legacy queued work. The legacy queue is in memory. Record the empty queue, the current worker roster and all open review tickets. Keep the coordinator idle. Stop the service only when safe.
2. Read `inspectStoppedMode()`. With no active mode, call `operator.stage({workstream,coordinator,session,pane}, epoch)`. Keep the returned object. Staging blocks both startup paths.
3. Call `operator.activate(staged, owners)`. Each owner contains workstream, idea, agent and threadId from an existing user link to a primary Codex Desktop chat or an explicitly selected Claude Desktop Code or Antigravity Desktop chat. The operator backs up the profile, pins the selected links and transfers review responsibility only for Agent Manager. Restart the same service with its original configuration. By default workers use Claude or Antigravity. Reviewers always use those providers. The owning Idea stays in its enrolled Desktop chat.
4. From the linked Idea, use the installed helper with a fresh key. For example, run `python3 -I -B ~/.agents/skills/agent-manager/idea_request.py '{"op":"dispatch","key":"sample1","label":"sample","brief":"Read the project README and summarize it.","kind":"claude"}'`. A proof marker only starts verification. Check with `python3 -I -B ~/.agents/skills/agent-manager/idea_request.py '{"op":"status","key":"sample1"}'`. Use the same key for a queued cancellation. Never repeat an uncertain start with a different key.
5. To return, finish or cancel queued work before stopping the service. Call `operator.drain(active)`. Outstanding review assignments, postings, deliveries or second opinions block this step. If refused, verify that the mode is still active and restart in that mode to reconcile them with the current writer. Retry drain only after settlement. Restart in draining mode if running results still need collection. Reconcile uncertain executions, outstanding delivery claims, incomplete batches and unresolved review activity. Stop again, call `operator.rollback(draining)`, verify the mode is absent and the coordinator is the sole review writer, then restart the original service. No new coordinator is needed.

After an interrupted transition, inspect the committed mode again. Use the same instance and generation. A staged trial can be rolled back directly. An active trial must drain first. The operator retains execution history and backup images under the profile's writer directory. Routine rollback uses the recorded state and never overwrites the registry with an older copy.

## Claude Desktop as the requesting Idea

The operator may enroll an existing Claude Desktop Code host during stopped-profile activation. Use its exact user-linked host ID. A CLI session alone does not establish a link. On macOS the server first checks the loopback socket owner, its Claude Desktop process ancestry and the live CLI registration. A missing or ambiguous process match fails closed. The server checks the Desktop session mapping and the matching completed Bash invocation and result. Archived chats and ambiguous hosts are ineligible. A missing verification receipt is not permission to repeat a dispatch.

Only dispatch, status and queued cancellation are supported for Claude. Use the native installed helper, for example `python3 -I -B ~/.claude/skills/agent-manager/idea_request.py --claude '{"op":"status","key":"sample1"}'`. The same literal command with `~/.agents/` in place of `~/.claude/` also works when installed. Replies use the existing inbox. The caller reads its inbox after running the helper. Worker results use the existing Desktop notice path. Keep the ordinary command and delivery paths for Codex.

## Antigravity Desktop as the requesting Idea

Run `npm run skill:install` after updating the server and plugin together. This installs the existing inbox hooks and a `run_command` completion hook. The macOS verification path was tested with Antigravity Desktop 2.41.1 in Applications. Only top-level Desktop conversations with matching native summary and transcript evidence qualify. The local app process and on-disk records are trusted. This does not defend against a compromised local account.

Use `agy:<conversation UUID>` as the owner thread ID. Initial activation and extension accept these entries. To add an approved owner to an existing local workstream, stop the service, reconcile and back up as for extension. Pass the complete approved roster for that one workstream to `operator.enroll(active, workstream, owners)`. Preserve every previous owner and generation. Verify both the returned mode and the actual pins before restart. Retry only after reconciling any interrupted write. Never enroll a CLI session, child, worker or Main. An existing link alone grants no rights.

The installed helper uses `--agy UUID` before the single JSON argument. The authenticated loopback endpoint issues a short-lived challenge. Only the matching Desktop hook can confirm it, with the same conversation, exact command, result and native transcript. The command must be the only tool in its step. The chat can dispatch, inspect status or cancel queued work. The original inbox receives replies and results, with a notice on the next model invocation. This is queue delivery, not a guarantee the user saw it. If a request is unconfirmed, inspect its original key.

## Optional background Codex workers

Only for an approved active local trial, the operator can set `AM_CODEX_SECOND_WORKERS=1` at service startup. This setting alone cannot activate a trial. Other values keep Codex workers disabled and explicit Codex dispatch returns HTTP 409. Leave it unset during ordinary startup. Never change the server’s own `CODEX_HOME`.

With the option enabled, fresh background jobs can use Codex through automatic selection or `"kind":"codex"` under the existing usage and capacity rules. The server checks the available quotas in the primary and second local homes, prepares an empty session and verifies the account before sending work. Requests cannot select accounts. The server may defer work or select a different eligible provider. Review jobs, desktop conversations and Hub routing are excluded.

To continue a completed secondary task, the same verified Idea sends a new dispatch key, the original label and the latest completed attempt ID in `followUp`. Omit `kind` or use `"kind":"codex"`. Do not pass a session, pane or account selector. The prior worker must have closed. Primary Codex continuations remain unavailable.

A continuation waits for a normal slot. The server checks the original machine, owner generation, secondary account, available quota and recorded session before opening a new shell with that session. It never starts a replacement conversation. A refusal asks the Idea how to proceed, including for quiet jobs and incomplete batches. Check status by the follow-up key before any retry. An uncertain prompt requires reconciliation.

Before disabling the option, finish or cancel queued Codex work. Restart without the setting only after verifying other work is safe. Results from already assigned jobs can still be collected using the recorded account and session. Explicitly queued Codex jobs remain held until cancellation or re-enabling. An uncertain start requires reconciliation.

## Review requests in the Agent Manager workstream

Use the same helper in the owning Idea with a unique key, numeric `pr`, full 40-character lowercase `head`, and one of these operations.

- `dispute` requests one more independent reviewer on the reviewed head. Repeat the same command to check for the saved opinion or retry a capacity deferral. A clean second verdict sends the disagreement to Main. It never overrides the first verdict or releases a hold.
- `merge-request` checks a ready PR or schedules another integration check after a failure. It does not approve a PR or wake Main. `deployment-request` remains a separate project-level decision after merge.

## Automatic merges

The active Agent Manager review writer processes same-repository ready PRs against main with a recorded agent opener, an enrolled originating Idea and a routed clean independent review. A draft stays out of the queue. For a review without merge, keep it in draft and use the existing explicit review procedure. Manual and root-origin exceptions remain outside this queue. Do not run a competing merge agent. The server never deploys the result automatically.

The existing classifier flags changes to existing tests, API surfaces, migrations and uncertain diffs. The server sends the owning Idea a `pr-merge` message with the PR, full head, classification and random code. Reply in that chat with the exact line `승인 #NUMBER CODE` to approve or `거절 #NUMBER CODE` to decline. A user message from the enrolled Codex, Claude or Antigravity Desktop conversation is required. A forwarded message, tool output, server receipt or Main approval cannot substitute. The local app and native records are trusted. A new chat generation or observed head change requires a fresh decision. Rechecks of the same protected head reuse its decision.

The private runner serializes integrations outside the review ledger lock. It fetches the GitHub test merge, matches both parents and runs typecheck, build, Vitest, standalone Python suites and an authenticated startup check with a temporary home. The runner requires macOS, sandbox-exec, a matching dependency installation and read access to the repository over SSH. Main remains idle. Failed checks go back to the Idea. When a dependency update needs separate integration, keep the PR on hold until the runner has the corresponding approved dependencies.

Before writing, the server rechecks the local writer, ownership, current head and base, publication, pause and round holds, review depth and public comment digest. It records the write intent before calling GitHub with the exact head. GitHub pins the head but cannot atomically pin the base in that request. Check the returned parents and tree against the tested merge. If another writer races, the reply is lost or the process exits during a write, do not blindly retry. Outstanding `sending` and `unknown` writes block drain, writer transfer and coordinator batch handoff for the affected PR. Inspect `server_merges` in the review ledger and the remote merge commit. Reconcile project-level exceptions before further action. A currently held PR stays held until the existing authorized release.
