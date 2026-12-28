# Architecture of Project Atlas

Project Atlas was called Agent Manager. The code, commands, paths and the older guides in this folder keep that name, and they call a project a `workstream`. The agent skill is now [`project-atlas`](../plugin/skills/project-atlas/SKILL.md). Its role guides and tools stay in `plugin/skills/agent-manager/`.

![Map of Project Atlas. You talk with the Main chat. If you ask, Main passes a task to an Idea chat. The Idea chat asks the server for a worker, the server starts it, and the result returns to the same Idea chat. The Idea chat adds findings to the Idea map. Main and Idea chats can also suggest ideas there, shown with a dashed outline until you accept or reject them. A home hub is optional and separate.](architecture-map.svg)

Solid arrows carry work and results. Dashed red arrows are suggestions, which wait for the user's decision.

The interactive version of this overview is [docs/architecture.html](architecture.html). On GitHub Pages it is at <https://soheunyi.github.io/project-atlas/architecture.html>. It opens with the map above and one task followed from start to finish. Below that it has a detailed system diagram with one button per data flow, the roles, a code map, the stores, the identity rules, the hub boundary and the known weak spots.

Both files describe `main` at `f1e10a6` (2026-12-28). Update them in the same pull request as a change to the architecture. The README, this file and the page all show the same picture, `docs/architecture-map.svg`. `test/architecture-docs.test.ts` checks that the three stay in step and that the files they name exist.

## Summary

- **One process per laptop.** `node server/main.ts` binds to `127.0.0.1:7777`. It serves the page, the JSON API and one server-sent event stream (`/api/events`).
- **One record.** herdr and the desktop apps (Claude, Codex, Antigravity) store no projects, ideas, places or messages. The registry (`~/.config/agent-manager/registry.db`) is the only record. One desktop service owns a profile and its writer lock.
- **Refresh loop.** `refresh()` runs every 5 s and 250 ms after a herdr change event. `collect()` in `server/snapshot.ts` runs one reader per source, and a reader skips files that have not changed. A failed reader becomes a health chip. `registry.reconcile()` gives each agent a stable manager ID. The page gets one full snapshot, then patches.
- **Main routes, Ideas own the work.** There is no coordinator agent. Main is where you discuss the project. When you ask it to pass work on, it finds the verified Idea chat that owns the task (`workerRouting.eligibleIdeas`) and sends it one brief. Main never submits worker requests.
- **A message is not a worker.** The inbox stores a message. A short notice can wake the chat (Codex and Claude, and Antigravity with an opt-in sidecar), and otherwise the message waits for the chat's next prompt. A message that a linked chat has not picked up after 10 minutes is reported to Main once (`server/unreadWake.ts`). None of this starts a worker. Only a verified request from the Idea chat does.
- **Agents suggest, the user decides.** The current Main can suggest a top-level Idea in its own project (`propose-idea`), and an Idea chat can suggest one below its own (`propose-child`) or suggest closing its own. Each suggestion waits on the map until the user accepts or rejects it. Findings show at once.
- **Verified requests.** In a project with active server dispatch, linking a Desktop chat to an open or active Idea gives it worker access once the server verifies the chat. `node scripts/workers-on.ts` turns on dispatch for a project while the server is stopped. The linked chat runs `idea_request.py` (`dispatch`, `status`, `cancel`, `review-plan`). The server accepts a request only after it matches the request to that chat's own completed command in the provider's records. Unverifiable requests fail closed.
- **Execution ledger.** Each request becomes a task, deduplicated by key. Starts are attempts. The first result of an attempt and its outbox receipt commit together, and delivery claims prevent a second send.
- **Scheduler.** `server/dispatch/` picks the provider by usage pace (Claude or Antigravity; both Codex accounts too when `AM_CODEX_SECOND_WORKERS=1`, kept in `~/.config/agent-manager/server.env`), with at most 6 workers per project. `server/workerReadiness.ts` checks an idle pane before reuse.
- **Results go to the owner.** `server/ideaDelivery.ts` delivers each worker's final reply to the owning Idea through the inbox and a wake notice: one at a time, quietly (`record-only`) or as one batch summary. Failures always arrive.
- **Review and merge.** The Idea opens a draft PR with `pr_review.py open` and chooses review depth and tier with `review-plan`. The review writer (a Python ledger) runs an independent reviewer, the merge queue tests the PR merged onto the current tip of `main`, and the server merges the exact head. Most PRs merge without a question. Changes to stored data or to the review or approval rules, and diffs that cannot be read in full, need the exact line `approve #N CODE` or `decline #N CODE`, typed by you in the owning Idea chat or in the current Main chat. A decline in either chat wins. The server takes Main from its own registry, and each code belongs to the link to Main that it was issued for. That link has a stored ID (`server/mainBinding.ts`), so a restart keeps the code valid, and another Main gets a new code. For a question like this, both the Idea chat and Main get the reason and the two lines. Main stays idle for all other merges. This works only for `soheunyi/project-atlas`, which the review tools find by its permanent GitHub number, so a rename does not stop them. The project that runs these reviews can be named `Agent Manager` or `Project Atlas` (`server/reviewProject.ts`).
- **Token history.** `server/tokenUsage.ts` records observed token counts by project, provider and role in `registry.db.usage.db` (90 days, no prompts or replies). `node scripts/token-usage.ts` compares time windows. Set `AM_TOKEN_USAGE=0` to stop recording. See [token-usage.md](token-usage.md).
- **Project folder.** The user can connect one folder to a project. The page then reads and saves the notes for that folder (the Research Map) in the Research Manager app's own file, under the app's own lock, and reads `project-history/` and the files behind it. There is no second copy. The registry keeps the chosen folder and which note belongs with which Idea or Main (by ID, no note text). Note text is in no snapshot or handoff. It goes into a message only when you add a note to your draft (**Add to message**) or mention it (**Mention in chat**, `web/src/research/mention.ts`), and it reaches a chat only when you send that message. A mention sends the words of the note, not its files, records or links. See `shared/projectAtlas.ts`.
- **Hub is separate.** The home hub is its own install on an always-on Mac, for the phone, alerts and relaying one task. It is not the dispatcher, and it shares no token or registry with the laptop.

## Where to look

| Area | Files |
| --- | --- |
| Refresh, routes, registry | `server/main.ts`, `server/registry.ts`, `server/snapshot.ts`, `server/snapshotWire.ts`, `server/herdr.ts` |
| Idea requests | `server/ideaCaller.ts`, `server/ideaRequests.ts`, `server/claudeIdea.ts`, `server/agyIdea.ts`, `server/ideaMapRequests.ts`, `server/workerRouting.ts` |
| Execution and workers | `server/executionStore.ts`, `server/dispatch/`, `server/workerReadiness.ts`, `server/workerLifecycle.ts`, `server/usage.ts` |
| Result delivery | `server/resultRouting.ts`, `server/ideaDelivery.ts`, `server/actions.ts`, `server/desktopNotice.ts`, `server/ideaWake.ts`, `scripts/inbox-hook.ts` |
| Review and merge | `plugin/skills/agent-manager/pr_review.py`, `server/reviewRuntime.ts`, `server/reviewProject.ts`, `server/serverReviewHost.ts`, `server/mergeQueue.ts`, `server/mergeApproval.ts` |
| Profile and dispatch activation | `server/registryWriter.ts`, `server/trialOperator.ts`, `docs/local-idea-trial.md`, `docs/server-dispatch.md` |
| Hub and relay | `server/hub*.ts`, `plugin/skills/relay/`, `docs/hub-plan.md` |
| App readers | `server/sources/` |
| Project folder, notes and history | `shared/projectAtlas.ts`, `server/atlasRoutes.ts`, `server/atlasStore.ts`, `server/researchMap.ts` |
| Token history | `server/tokenUsage.ts`, `server/usageFiles.ts`, `scripts/token-usage.ts` |
| Page | `web/src/` (React 19, Vite) |

For commands and rules, see [AGENT_README.md](../AGENT_README.md). For the design history and milestones, see [PLAN.md](../PLAN.md).
