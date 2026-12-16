# Direct Idea workers on one local workstream

The normal service uses the registered coordinator. A trial keeps that coordinator registered and idle. No Hub mount, server merge, identity migration or permission change is part of this procedure. Obtain the user's approval for both activation and rollback before running on a real profile.

## Try it without changing your setup

With Node 24 and dependencies installed, run `node_modules/.bin/vitest run test/local-trial.test.ts test/local-idea-service.test.ts`. These tests use disposable homes and local stand-ins for Herdr and Codex. The HTTP test starts the actual server, sends a verified request, kills and restarts it twice, and checks for one prompt and one result.

## Operator sequence

Use the internal functions in `server/trialOperator.ts` on the machine holding the original profile. The operator supplies a reconciliation callback. The callback must verify the exact coordinator session and pane are idle, free of drafts and pending input, that prior dispatch and review activity is accounted for and that no unrelated work would be interrupted. Never use the test callback on a real profile.

1. Before stopping the service, finish or explicitly cancel legacy queued work. The legacy queue is in memory. Record the empty queue, the current worker roster and all open review tickets. Keep the coordinator idle. Stop the service only when safe.
2. Read `inspectStoppedMode()`. With no active mode, call `operator.stage({workstream,coordinator,session,pane}, epoch)`. Keep the returned object. Staging blocks both startup paths.
3. Call `operator.activate(staged, owners)`. Each owner contains workstream, idea, agent and threadId from an existing user link to a primary Codex Desktop chat. The operator backs up the profile, pins the selected links and transfers review responsibility only for Agent Manager. Restart the same service with its original configuration. Workers and reviewers use Claude or Antigravity. This trial lacks verified Codex worker account bindings. Explicit Codex worker requests return HTTP 409 before queuing. Automatic selection skips Codex. The owning Idea chat still uses Codex Desktop.
4. From the linked Idea, use the installed helper with a fresh key. For example, run `python3 -I -B ~/.agents/skills/agent-manager/idea_request.py '{"op":"dispatch","key":"sample1","label":"sample","brief":"Read the project README and summarize it.","kind":"claude"}'`. A proof marker only starts verification. Check with `python3 -I -B ~/.agents/skills/agent-manager/idea_request.py '{"op":"status","key":"sample1"}'`. Use the same key for a queued cancellation. Never repeat an uncertain start with a different key.
5. To return, finish or cancel queued work before stopping the service. Call `operator.drain(active)`. Outstanding review assignments, postings, deliveries or second opinions block this step. If refused, verify that the mode is still active and restart in that mode to reconcile them with the current writer. Retry drain only after settlement. Restart in draining mode if running results still need collection. Reconcile uncertain executions, outstanding delivery claims, incomplete batches and unresolved review activity. Stop again, call `operator.rollback(draining)`, verify the mode is absent and the coordinator is the sole review writer, then restart the original service. No new coordinator is needed.

After an interrupted transition, inspect the committed mode again. Use the same instance and generation. A staged trial can be rolled back directly. An active trial must drain first. The operator retains execution history and backup images under the profile's writer directory. Routine rollback uses the recorded state and never overwrites the registry with an older copy.

## Review requests in the Agent Manager workstream

Use the same helper in the owning Idea with a unique key, numeric `pr`, full 40-character lowercase `head`, and one of these operations.

- `dispute` requests one more independent reviewer on the reviewed head. Repeat the same command to check for the saved opinion or retry a capacity deferral. A clean second verdict sends the disagreement to Main. It never overrides the first verdict or releases a hold.
- `merge-request` for an open ready PR and `deployment-request` for a merged PR notify Main once per item. Main verifies the current revision, approvals and integration before taking action. The server cannot perform either action.
