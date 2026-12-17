# Architecture

The interactive version of this overview is [docs/architecture.html](architecture.html). On GitHub Pages it is at <https://soheunyi.github.io/agent-manager/architecture.html>. It has a system diagram with one button per data flow, the roles, a code map, the stores, the identity rules, the hub boundary and the known weak spots.

The page describes `main` at `0d6110c`, after the coordinator was retired (PRs #274 and #277) and local token history was added (PRs #278 and #279). Update it in the same pull request as a change to the architecture.

## Summary

- **One process per laptop.** `node server/main.ts` binds to `127.0.0.1:7777`. It serves the page, the JSON API and one server-sent event stream (`/api/events`).
- **One record.** herdr and the desktop apps (Claude, Codex, Antigravity) store no workstreams, ideas, places or messages. The registry (`~/.config/agent-manager/registry.db`) is the only record. One desktop service owns a profile and its writer lock.
- **Refresh loop.** `refresh()` runs every 5 s and 250 ms after a herdr change event. `collect()` in `server/snapshot.ts` runs one reader per source. A failed reader becomes a health chip. `registry.reconcile()` gives each agent a stable manager ID.
- **Main routes, Ideas own the work.** There is no coordinator agent. Main finds the enrolled Idea chat that owns a request (`workerRouting.eligibleIdeas`) and sends it one brief. Main never submits worker requests.
- **Verified requests.** An enrolled Idea chat runs `idea_request.py` (`dispatch`, `status`, `cancel`, `review-plan`). The server accepts a request only after it matches the request to that chat's own completed command in the provider's records. Unverifiable requests fail closed.
- **Execution ledger.** Each request becomes a task, deduplicated by key. Starts are attempts. The first result of an attempt and its outbox receipt commit together, and delivery claims prevent a second send.
- **Scheduler.** `server/dispatch/` picks the provider by usage pace (Claude or Antigravity; both Codex accounts too when `AM_CODEX_SECOND_WORKERS=1`, kept in `~/.config/agent-manager/server.env`), with at most 6 workers per workstream. `server/workerReadiness.ts` checks an idle pane before reuse.
- **Results go to the owner.** `server/ideaDelivery.ts` delivers each worker's final reply to the owning Idea through the inbox and a wake notice: one at a time, quietly (`record-only`) or as one batch summary. Failures always arrive.
- **Review and merge.** The Idea opens a draft PR with `pr_review.py open` and chooses review depth and tier with `review-plan`. The review writer (a Python ledger) runs an independent reviewer, the merge queue tests the merge commit, and the server merges the exact head. Protected changes need the exact line `approve #N CODE` or `decline #N CODE`, typed by you in the Idea chat. Main stays idle.
- **Token history.** `server/tokenUsage.ts` records observed token counts by workstream, provider and role in `registry.db.usage.db` (90 days, no prompts or replies). `node scripts/token-usage.ts` compares time windows. Set `AM_TOKEN_USAGE=0` to stop recording. See [token-usage.md](token-usage.md).
- **Hub is separate.** The home hub is its own install on an always-on Mac, for the phone, alerts and relaying one task. It is not the dispatcher, and it shares no token or registry with the laptop.

## Where to look

| Area | Files |
| --- | --- |
| Refresh, routes, registry | `server/main.ts`, `server/registry.ts`, `server/snapshot.ts`, `server/snapshotWire.ts`, `server/herdr.ts` |
| Idea requests | `server/ideaCaller.ts`, `server/ideaRequests.ts`, `server/claudeIdea.ts`, `server/agyIdea.ts`, `server/workerRouting.ts` |
| Execution and workers | `server/executionStore.ts`, `server/dispatch/`, `server/workerReadiness.ts`, `server/workerLifecycle.ts`, `server/usage.ts` |
| Result delivery | `server/resultRouting.ts`, `server/ideaDelivery.ts`, `server/actions.ts`, `scripts/inbox-hook.ts` |
| Review and merge | `plugin/skills/agent-manager/pr_review.py`, `server/reviewRuntime.ts`, `server/serverReviewHost.ts`, `server/mergeQueue.ts`, `server/mergeApproval.ts` |
| Profile and enrollment | `server/registryWriter.ts`, `server/trialOperator.ts`, `docs/local-idea-trial.md`, `docs/server-dispatch.md` |
| Hub and relay | `server/hub*.ts`, `plugin/skills/relay/`, `docs/hub-plan.md` |
| App readers | `server/sources/` |
| Token history | `server/tokenUsage.ts`, `server/usageFiles.ts`, `scripts/token-usage.ts` |
| Page | `web/src/` (React 19, Vite) |

For commands and rules, see [AGENT_README.md](../AGENT_README.md). For the design history and milestones, see [PLAN.md](../PLAN.md).
