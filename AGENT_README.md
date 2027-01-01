# Project Atlas: README for agents

Project Atlas is the new name of Agent Manager. Internal paths, headers and settings keep the old name.

A **persistent agent** is a lasting role on the Agents map. It can keep its context and findings when another chat replaces its connected chat. It does not run all the time, and the role alone gives no access. In code, commands, fields, logs and older documents it is an `idea` or Idea, and its connected chat is an Idea chat or idea thread. Do not rename those.

This file is for AI agents. People should read [README.md](README.md).

Read the part that matches your job:

- You are an agent that **uses** Project Atlas (Main, the connected chat of a persistent agent, or a worker): read "Use Project Atlas".
- You are an agent that **changes this repository**: read all of this file.

## Use Project Atlas

Use only the installed `project-atlas` skill. It replaces the `agent-manager` skill. The role guides and tools stay in `plugin/skills/agent-manager`:

- [plugin/skills/project-atlas/SKILL.md](plugin/skills/project-atlas/SKILL.md): every agent. Roles, report your task, send messages, and which role guide to read.
- [plugin/skills/agent-manager/main.md](plugin/skills/agent-manager/main.md): Main only. Stay at the level of plans and oversight, and re-route work that a persistent agent owns.
- [plugin/skills/agent-manager/idea.md](plugin/skills/agent-manager/idea.md): persistent agents and Main. Find your Project, request workers and record findings.
- [plugin/skills/agent-manager/worker.md](plugin/skills/agent-manager/worker.md): workers only. Do one brief and end with a summary.

Rules that apply to every agent:

- Call only the commands in the skill. Do not call other URLs of the server.
- Never print the token from `~/.config/agent-manager/token`, never write it to a file and never put it in a URL.
- A desktop thread (Main or a connected chat) never starts, prompts, waits on or closes workers. Main sends a brief to the persistent agent's one connected chat in the same Project, also when Herdr is missing or no worker can run (“Send the brief” in `main.md`). Only that chat can submit a verified worker request. The server derives worker access from the link automatically. See [local routing](docs/local-idea-trial.md).
- Enrolled persistent agents can submit proposals. The verified current Main can suggest a new top-level persistent agent or move a waiting suggestion to the top level. Only the user approves "done", "dropped" and new persistent agents.
- Only the user answers approval prompts in worker panes.

## Places

Each agent has one place. The server derives it from the registry (`shared/places.ts`).

| Place | Runs in | Set by | Talks to |
|---|---|---|---|
| Main (★) | Desktop app thread (Claude, Codex or Antigravity) | User attaches it to the workstream | User, connected persistent agents |
| Persistent agent (`idea`) | Its connected chat, a desktop app thread | User connects the chat to the agent | User, connected persistent agents |
| Worker | herdr pane, tab `workers` | `op:"dispatch"` only | The server records results for the persistent agent that owns the work |
| Subagent | Inside its parent app | The app | Its parent |

A thread is in at most one workstream. An agent with no place is "not linked".

## Communication

herdr is the transport for every agent that runs in a pane. The server reaches desktop threads through an inbox.

| From → to | Path |
|---|---|
| Main → persistent agent | Send one brief to the connected chat, checked against the current link. It needs no worker access. |
| Persistent agent → server | Use the installed verified request helper (`idea_request.py`). |
| Worker → persistent agent | The server captures the result and applies the requested completion policy. |
| Server → Main | Exceptions such as sign-in errors. |

### Inbox delivery to desktop threads

For ordinary sends and the web message router, Codex chats loaded by the local CLI app-server receive the full message through `turn/start` (idle) or `turn/steer` (working). By default Agent Manager connects through `codex app-server proxy`. Set `AM_CODEX_APP_SERVER_SOCKET` to select an existing owner’s Unix control socket. Desktop can hold a chat in its own app-server. If the local server cannot accept a send, delivery uses the inbox below. A lost receipt after submission is reported as uncertain. Peer mailbox exchanges retain their inbox and receipt workflow.

1. **Storage.** `POST /api/act/send` stores the message with outcome `queued` (HTTP 202). The page shows the waiting count.
2. **Wake notice (optional).** Codex gets a short notice through `codex queue`. A live Claude Code session gets a notice on its local messaging socket. An Antigravity Desktop chat gets a fixed notice through the opt-in `agent-manager-wake` sidecar (`server/agyWake.ts`, `sidecars/agy-wake/`) only while its long poll is open and the exact primary Desktop conversation has no running turn and the message is unread. A command that a finished turn left running does not stop the notice. The notice has the message number, never the text, sender or titles. `codexNotice`, `claudeNotice` and `agyNotice` (`"sent" | "unconfirmed" | "unavailable"`) in the reply report the attempt. An `unconfirmed` or `unavailable` notice leaves the message in the inbox and releases the coalescing claim. A notice that was certainly never sent is tried once more when the chat can take it: a Claude chat that is reachable and idle again after it had no process, an Antigravity conversation whose turn ended while the sidecar is connected, or a Codex notice that the server still held back when it stopped. The list of these messages is in the `unsent_notices` table, so it survives a restart. An entry is removed before its notice is sent. A send that started, or whose result is unknown, is never repeated. Server alerts to Claude chats keep their own retry and are not in this list. If an earlier wake to the same thread succeeded less than 10 min ago and its message is still unread, no new wake is sent: that wake's inbox read also delivers the new message. The reply then has `wakeCoalescedWith` (the earlier message ID) instead of a notice field.
3. **Mid-turn pickup (Codex).** The Codex `PostToolUse` hook reads the current desktop chat’s inbox after supported tool calls and adds waiting messages to the running turn. For ordinary sends and the web message router, a chat with a turn in progress gets up to 15 s for this pickup. Agent Manager sends the wake when the turn ends or the grace period expires, and skips it if the message has already been picked up. Chats with no known running turn get the wake immediately if the message is unread. On pickup, Agent Manager asynchronously requests deletion of each pending Codex notice by its exact CLI submission ID through the experimental app-server method `thread/queue/delete`. The IDs are kept in the `codex_wakes` table of the registry until Codex confirms, so a restart or a failed deletion is retried (after 5 s, then with growing pauses up to 10 minutes). Only an unchanged notice is deleted. A waiting input that the user edited, and any other input, stays. Each chat is handled on its own, so a failure in one does not delay another. A notice can still appear if its turn already started, its ID was not received, Codex does not answer, or more than 2,000 inputs wait in that chat.
4. **Pickup.** The message is marked read only when a prompt hook or a `GET /api/act/inbox` call (without `peek=1`) fetches it.
5. **No pickup.** For a linked desktop chat that is not working, `server/unreadWake.ts` checks unread mail on each refresh. It asks Codex to resume a closed chat (see below) up to three times, two minutes apart. After 10 minutes without a pickup it sends Main one message with the chat, the reason and what the user can do. The next alert for that chat is possible only after it picked up its mail. Main gets no alert about its own mail. Mail older than 24 hours gives no alert. The messages stay unread in every case.
6. **Closed Claude chat.** The server cannot start a Claude Desktop chat that has no process, but another running Desktop chat can, with its `SendMessage` tool. If a linked chat's notice was certainly never written, its message is still unread after 20 seconds and no process runs the chat, `server/claudeRelay.ts` asks one idle Claude Desktop chat of the same workstream (Main last). The request is a fixed notice without a target. The prompt hook of the asked chat gets the target's `local_` ID and a fixed line from the server, once and within two minutes, after a second check of both chats and the unread mail. The original message is never sent through the asked chat. A target gets one request until it reads its mail, also after new messages, a restart or an uncertain result (`claude_relays` in the registry). Only the inbox read counts as success. Without a suitable chat, or if the mail stays unread, step 5 still alerts Main.
   - Cost: one short turn in the asked chat, which the user can see there, and one turn in the woken chat with its whole context.
   - Limits: Claude Desktop must run with an idle chat of the same workstream. `SendMessage` can be missing or ask for permission, and the server cannot see that. Notices with their own retry, such as review results, are not covered.

For a new message between Main and an enrolled persistent agent, in either direction, when the recipient is a Codex Desktop chat and server mode is active, the server can send Codex Desktop a `codex://threads/wake/<id>` link after queueing the notice. Desktop then resumes that chat and runs the queued notice without showing a window or changing the selected chat. The link is undocumented (seen in app version 26.1218.51550). This requires a confirmed completed turn (including compressed history), an unchanged owner and no other pending inbox or Codex input. If the Codex app is not running, the server does not launch it and the notice stays queued. It never submits a second prompt or resumes the thread on the CLI. Check inbox pickup separately. If the notice remains unread, confirm the destination before retrying. A withdrawal is another message and must be read with the earlier brief.

A message the user sends from the web page to a Codex Desktop chat uses the same link, for any chat the page can write to and without enrollment. So does unread mail of a chat that is linked to a workstream, from any sender (step 5). The link is sent only after a confirmed completed turn, while the message is still unread, and only when every input waiting in Codex for that chat is a notice this server queued. Other unread inbox messages do not stop it. The notice IDs survive a server restart. A notice whose ID was never received keeps the chat closed until it is opened by hand.

New project-history notes: when the chat's folder (or the main checkout of its worktree) has a `project-history/`, the prompt hooks below name the notes created since the chat's last prompt, up to 5 and a count of the rest. Claude and Codex get the filenames in the prompt context. Antigravity gets a count and a `--history <conversationId>` command on the first model call of a turn. The first look at a history only records the position. No chat is woken. Positions are in `~/.config/agent-manager/history-seen/`. See `plugin/hooks/project-history.mjs`.

Prompt hooks:

- Claude Code and Codex: `UserPromptSubmit` runs `scripts/inbox-hook.ts`. It looks up the session by `session_id` (`GET /api/act/inbox?session=...`) and returns the messages as `hookSpecificOutput.additionalContext`.
- Antigravity: `PreInvocation` peeks at the current desktop conversation’s inbox before each model call. A fixed `systemMessage` asks the agent to run the installed hook with `--read <conversationId>`. Only that tool call consumes messages, keeping sender text in tool output. An unchanged batch is suppressed for up to a minute within a turn. The Stop hook clears that conversation’s suppression record without reading messages or continuing the turn. Without the opt-in `agent-manager-wake` sidecar running and enabled in Antigravity Automations, an idle conversation still needs a new invocation.
- Both hooks time out after 2 s and fail open: on any error they print nothing (or `{}`) and exit 0. They read the token only for the local `Authorization` header. The opt-in sidecar (`node scripts/skill.ts install-agy-wake`) is not added or enabled by `npm run skill:install`.

### Agent identity

An agent names itself (`ME` in skill section 1):

- Codex, in herdr or the app: `codex-thread:$CODEX_THREAD_ID`. Never `$HERDR_PANE_ID`: Codex agents share one daemon, so that variable can name another pane.
- Other herdr agents: `$HERDR_PANE_ID`.
- Claude desktop app: `claude-app:$CLAUDE_CODE_HOST_SESSION_ID`.
- Antigravity app: `agy-app:$ANTIGRAVITY_CONVERSATION_ID`.

The registry tracks herdr agents by their own session ID, not by pane. When a pane gets a new session, reconcile (`server/registry.ts`) usually makes a new row and ends the old one.

## Skill install

`npm run skill:install` (`scripts/skill.ts`):

- Claude Code (`~/.claude/skills`) and Codex (`~/.agents/skills`): separate symlinks to `plugin/skills/project-atlas`, `plugin/skills/agent-manager` and `plugin/skills/relay`. The uninstall command removes the links when they belong to this installation and preserves unrelated skills.
- `project-atlas` is the skill. `agent-manager` is only a folder: it has no `SKILL.md`, so no app lists it. Keep its link, because it holds the role guides and the tools, and the server verifies worker requests by those paths. `test/skill-names.test.ts` checks both.
- Update in this order: run `npm run skill:install` right after you update the checkout that the links point to. Until then, a computer that never had the `project-atlas` link has no skill.
- If the `agent-manager` target is not our link, install leaves it alone and also skips `project-atlas`, because the tools would be missing.
- Going back to a release without `project-atlas` leaves a dead `project-atlas` link. Claude Code and Codex ignore it. Delete it by hand if you want. Do not run `skill:uninstall` only for this: it also removes the hooks, and Codex may then ask you to trust them again. Run `skill:install` from the older release so that the Antigravity copy goes back too.
- Antigravity: `agy plugin install plugin/` (a copy). The plugin itself stays `agent-manager`, so a reinstall replaces the old copy and its hooks.
- Both apps install a `UserPromptSubmit` hook. Codex also installs `PostToolUse` in `~/.codex/hooks.json`. Claude configures the status line in `~/.claude/settings.json`. The previous file is kept as `*.bak-agent-manager`. Hook commands use the absolute path of the `node` on PATH, because apps can start hooks with a short PATH.
- Running it again changes nothing. It replaces or removes only its own entries. `skill:status` and `skill:uninstall` exist.

## API notes

- The server binds to 127.0.0.1 and checks the `Host` header.
- Every `/api` call needs `Authorization: Bearer <token>`. Some `GET` routes also accept `?token=`, but writes accept the header only.
- Every message and parent change is logged in the registry with its outcome.

## Workers and dispatch

- `op:"dispatch"` (`server/dispatch.ts`) decides `reuse-chat` (warm chat, idle under 15 min), `fresh-session` (restart in the same pane, with a handoff block for a follow-up), `new-slot` (new pane) or `queue`.
- Use the original request key for status or queued cancellation.
- Idle reuse (`server/workerReadiness.ts`): when Herdr reports `interactive_ready`, Herdr's status is the primary signal. Dispatch then protects only an unsent draft (ANSI styling separates a dim suggestion from typed text, including colon-form SGR colors), background work shown under the input box, unread messages waiting for the worker, and readiness. A failed Herdr agent read rejects the pane; it never falls back to the reply-based check. It never parses the final reply for eligibility. It rechecks immediately before input reaches a pane, tries another idle pane when one fails, and queues with a per-pane `reason` (reviews: `review deferred: ...`) instead of opening a new pane while an idle worker exists. Without `interactive_ready`, the older reply-based check applies.
- Panes in the `workers` tab fill a grid: 1x1, then 1x2, 2x2, 2x3. Bare shells left by stopped workers are reused.
- Tiers: `light` by default, `heavy` with a `tierReason`. The server picks the provider by usage headroom.
- A pane in the `workers` tab without a dispatch record gets a "hand-started" alert to Main, at most once per 24 h for the same text.

## Change this repository through a pull request

This is the only full description of the process. Other documents link here. It applies only to `soheunyi/project-atlas`. Other projects follow their own rules. Ordinary worker requests and messages do not change.

The server assigns no reviewer, sends no approval code and merges nothing. Before the first use, read [Switch and return](#switch-and-return).

| Role | Work |
|---|---|
| **Author**: the persistent agent that owns the area | Makes the change, runs related tests, opens the PR, fixes findings if reviewed |
| **Reviewer (optional)**: when the user asks or Main selects a review for risk, a Claude or Codex session that did not plan or write the change | Reads the whole change, read-only |
| **GitHub Actions** | Runs the full check once, on the PR combined with `main` |
| **Main** | Decides whether to request an independent review, checks GitHub Actions, asks the user for sensitive changes, merges the PR, confirms the result |
| **User** | Decides about sensitive changes, and may ask for an independent review |

### 1. Author: open the PR

- Work in your own worktree and branch. Never push to `main`, and never merge.
- Keep one PR per problem area. Check the open PRs first, including drafts, and add a follow-up to the PR that already covers the area. If another persistent agent owns it, ask the user where the follow-up belongs.
- Split a change of more than 800 lines outside tests, or say in the description why it cannot be split.
- Open a draft with `gh pr create --draft`. In the description, give the change, the related tests that you ran, and whether it is sensitive (step 4).
- Would the user notice something that they did not ask for, such as a window, a sound, a message to someone or a cost? Then keep the draft and ask about that effect in one plain sentence.
- When the work is finished, mark the PR ready. This starts the full check. Send Main one report with the PR number and the full head SHA.
- Push a finished fix in one go and send the new SHA. Each push to a ready PR starts a new full check. Do not switch between draft and ready to start one.

### 2. Reviewer (optional): read the exact commit

For ordinary PRs after the transition, independent review is skipped by default. Main requests one only when the user asks for it or when Main judges the change risky enough to warrant a second pair of eyes (for example complex server, storage or security changes). When no review is selected, skip this step and do not block the merge for lacking a review.

When Main selects a review, use the connected chat of another persistent agent on Claude or Codex. If none fits, start one new Claude or Codex session in the read-only mode of that tool. A session that planned or wrote the change, or a subagent of it, is not independent.

Give the reviewer the PR number, the full head SHA and this section. Leave out the author's conclusions and other findings.

- Review the entire difference from `main` in every round. Trace each user action through state, storage and recovery.
- Change no file, branch or PR. Report the full SHA, what you ran and what you could not check. If you cannot read the whole difference, say so.
- Grade each problem from P0 (worst) to P3 (minor). Losing something that the user wrote, a security or permission fault, and a feature that cannot be used are P2 or higher.
- Start with one line: `Actionable findings` (a P0, P1 or P2 is open), `Follow-ups only` (only P3s are open) or `No findings`.

Main posts the report on the PR, unchanged and with the SHA. A P0, P1 or P2 goes back to the author. P3s do not block, and the author keeps them for later work. Once a review is selected for a PR, a new commit needs a new review of the whole change. If the third review still has a P2 or higher, stop. The user then decides to split the PR or to allow one more round.

### 3. Main: check before the merge

Read the current state immediately before the merge. `HEAD_SHA` is the full head SHA (and the reviewed SHA when a review was selected).

```sh
R=soheunyi/project-atlas; N=<PR number>; HEAD_SHA=<current full SHA>
gh pr view "$N" -R "$R" --json state,isDraft,baseRefName,headRefOid,mergeable
gh api "repos/$R/commits/main" --jq .sha
RUN=$(gh run list -R "$R" --workflow pr-checks.yml --event pull_request --commit "$HEAD_SHA" --limit 1 --json databaseId --jq '.[0].databaseId')
gh run view "$RUN" -R "$R" --json displayTitle,status,conclusion,jobs --jq '.displayTitle, .status, .conclusion, (.jobs[] | "\(.name): \(.conclusion)")'
JOB=$(gh run view "$RUN" -R "$R" --json jobs --jq '.jobs[] | select(.name == "Atlas verified candidate") | .databaseId')
gh run view -R "$R" --job "$JOB" --log | grep -Eo 'Verified PR #[0-9]+: base=[0-9a-f]{40} head=[0-9a-f]{40} merge=[0-9a-f]{40} tree=[0-9a-f]{40}'
```

The last line is the result of the full check, and the run summary shows it too. Keep it for step 5. `merge` is the temporary commit that was tested, and `tree` is its content.

**Stop if one of these is true:**

- The PR is a draft, is closed, has a conflict or does not target `main`. If `mergeable` is `UNKNOWN`, GitHub is still checking, so read it again.
- A review was requested by the user or selected by Main for this PR, and it is missing, is for another SHA, has an open P0, P1 or P2, or did not cover the whole change. (If no review was selected, do not stop because there is no review.)
- The newest `Atlas PR checks` run for this head, or its job `Atlas verified candidate`, is missing, still running, skipped, cancelled or failed.
- The `Verified` line is missing, or its PR number, `base` or `head` is not this PR, the current `main` and the current head.
- A question about the change is still open.
- The change is sensitive and the user has not approved this SHA.

GitHub can show a PR as mergeable although the full check, a selected review or the approval is missing. Do not use that label as evidence.

**If `main` moved,** the check is out of date. The author merges the current `main` into the PR branch and pushes. The new head needs a new full check, a new review if a review was selected for this PR, and, for a sensitive change, a new answer from the user. Do not rerun the old run or switch the PR between draft and ready. Neither one is sure to test the current combination.

### 4. User: decide about sensitive changes

A change is sensitive if one of these is true. If you are not sure, treat it as sensitive.

- It can change or delete stored data.
- It changes the rules for review, approval or merging. This includes this section, the role guides and the GitHub Actions workflow of the full check.
- The whole difference cannot be read, for example because GitHub cuts it off.

Main asks last, after the full check (and any selected review) passes. In the current Main chat, say in plain words what the user would notice or could lose, what the change covers and what you recommend. Name the PR and the commit.

- Only an answer that the user types in the Main chat, to this question, counts. A relayed message, an agent's report, an earlier general "go ahead" and a comment or approval on GitHub do not count.
- An answer covers one head SHA. After a new commit, ask again. A refusal holds for that commit.
- Never write an approval for the user, in chat or on GitHub.

Other changes need no question.

### 5. Main: merge and confirm

Do step 3 again if anything could have changed. Then merge the PR on GitHub with the checked SHA, and read what landed:

```sh
gh pr merge "$N" -R "$R" --merge --match-head-commit "$HEAD_SHA"
MERGED=$(gh pr view "$N" -R "$R" --json state,mergeCommit --jq 'select(.state == "MERGED") | .mergeCommit.oid')
gh api "repos/$R/git/commits/$MERGED" --jq '"parents=\([.parents[].sha] | join(" ")) tree=\(.tree.sha)"'
```

- Do not use `--admin` or `--auto`, and do not push to `main`.
- There must be exactly two parents, `base` and then `head` of the `Verified` line, and the same `tree`. The merge commit itself has a new SHA. GitHub can fix only the head in the merge command, so `main` can still move at the last moment.
- If a value differs, stop. Merge nothing else and do not deploy. Tell the user which value differs, and let them decide.
- If the reply is lost or unclear, read the PR state first. Do not repeat the merge while the result is unknown.
- Report the result to the user once. A deployment is a separate request.

### What one GitHub account cannot do

The user and all agents share one GitHub account. GitHub cannot tell who wrote a comment or pressed merge, and an author cannot approve their own PR there. So GitHub does not enforce an optional independent review or the user's approval. Both depend on Main following this section. Do not describe them as technically blocked, and do not add accounts, approval bots or another merge tool to imitate this.

### Switch and return

Only one process may be in use. Never let the server and Main merge in the same period, because each would run its own full check.

**Switch.** The transition PR that introduces this section still goes through the old server process (full/heavy independent review, server integration and user approval), and only the server runs its full check. The workflow writes `Transition PR` in its summary there and skips `Atlas verified candidate`. For every later PR, a skipped job is a stop.

1. From the merge of that PR until step 3 is done, mark no PR ready. Otherwise both processes test it.
2. Finish or hold every server review and merge. Settle each merge with the state `sending` or `unknown` while still on the earlier release (see [recovery](docs/local-idea-trial.md#retired-pr-automation)). Inspect the `workers` tab in Herdr for leftover `review-pr-*` panes: never interrupt a running worker or close a pane with an unsent draft, and safely close finished `review-pr-*` panes before switching so they do not occupy slots at the 6-worker cap.
3. With the user's approval for the deployment, restart the server on this release (`scripts/restart-server.sh`). There is no toggle or setting: this release stops PR automation unconditionally (`server/main.ts` no longer loads `prReviewRuntime.ts` or publishes worker completions to PR reconciliation, `server/localTrialCore.ts` never attaches PR review/merge runtime or `main_bindings`, and `server/trialOperator.ts` never invokes `pr_trial.py`; `server/localTrialCore.ts` keeps only a read-only `completedLegacyReview` check so any missed finished single-PR `review-pr-*` pane can still retire cleanly at the worker cap without running automation or touching a missing ledger). Verify it is off before marking any PR ready: `/api/act/idea-worker` rejects `review-plan` (and `dispute`, `merge-request`, `deployment-request`) with HTTP `403` before issuing a proof challenge, no `pr_(merge|runtime|trial|integration|review).py` process runs across refreshes or restarts, `~/.config/agent-manager/reviews/pr-review.db` stays unchanged, no finished `review-pr-*` pane blocks ordinary worker slots, and ordinary `whoami`, `send`/`inbox` and `dispatch` keep working (`npx vitest run test/phase3-auto-pr-sunset.test.ts` checks this automatically). Run `npm run skill:install` from the checkout that the skill links point to.
4. Use this section from then on. For ordinary PRs after the switch, independent review is optional by default (only when the user asks or Main selects it for risk), while GitHub Actions full checks, candidate verification, direct user approval for sensitive changes and post-merge confirmation apply to every PR. An open PR needs a new full check here (and a new review if selected). Old verdicts and `approve #N CODE` lines do not carry over. A PR on hold stays on hold.

**Return.** Use this if the new process fails in practice. Returning to `11515d86` without profile re-activation works **only** when the pre-transition active profile (`instance` and `epoch` in `authority.db`) was not rolled back, re-activated or newly created on this release.

1. Stop merging. Let a merge that is in progress finish, and confirm its result.
2. With the server stopped, run the read-only pre-flight check `inspectLegacyReturn()` from `server/trialOperator.ts` (compares `authority.db` against `~/.config/agent-manager/reviews/pr-review.db` without writing anything):
   - **`direct-return`**: `pr-review.db` has `review_writer.mode='server'` and `review_trial(instance, epoch)` matching `authority.db`. Restoring `11515d86` starts directly with no stored-data change.
   - **`rollback-and-reactivate`**: no `pr-review.db` exists yet (fresh profile enabled on this release) or `review_writer` is in `coordinator` mode. Drain and roll back the local mode on this release while stopped (`trialOperator.drain` then `rollback`), restore `11515d86`, initialize the ledger offline if absent (in that checkout, which has its own `pr_review.py` and `pr_trial.py`: `python3 -I -B -c "import sys; sys.path.insert(0, 'plugin/skills/agent-manager'); import pr_review as r; c = r.ledger(); c.__enter__(); c.__exit__(None, None, None)"`), then stage and activate under `11515d86`.
   - **`blocked-stale-review-writer`**: the profile was rolled back or re-activated on this release while `pr-review.db` still records an older `(instance, epoch)` in `mode='server'` (or the ledger/workstream is mismatched). **Stop Return before deploying `11515d86`** (its `pr_trial.py` refuses mismatched `instance`/`epoch` on verify, drain and activate). Keep this release running and escalate to the user; never overwrite live databases or hand-edit `pr-review.db`.
3. Restore the earlier server automation wiring and rules (for example from pre-transition commit `11515d86`) with a PR through this section. It is a sensitive change. Keep `.github/workflows/pr-checks.yml` in this PR, because GitHub cannot check the PR without it.
4. With the user's approval, disable the workflow `Atlas PR checks` on GitHub. Then deploy the restored server (following the pre-flight path from step 2), and confirm PR automation is active before a PR is marked ready.

Both directions preserve `~/.config/agent-manager/reviews/pr-review.db` (included automatically in stopped-profile backups by `server/trialBackup.ts` whenever present), existing `main_bindings` rows in `registry.db`, `registry.db`, `authority.db`, `local-*.db` and `writer/backups/`. This release no longer contains `pr_review.py`. To read the ledger with `status` or `plan`, run that file from a separate checkout of `11515d86`. Never delete or edit these records by hand.

## Usage tracking

### Local worker observations

`GET /api/worker-runs` on the desktop listener requires the desktop bearer header. It returns up to 256 recent server assignments in reverse order and a count since this process started. Rows omit labels, prompts, pane names, native session IDs, replies and file paths. No persistence, phone projection or extra transcript reads. A restart clears history and excludes assignments that began before startup.

- Each assignment starts a new observation, even when reusing a worker. Assignment does not establish prompt delivery. Only a transition from observed working to idle or done produces `observedWorkingMs`. That interval ends at the first quiet poll. It does not establish success. Brief tasks between polls can go unobserved. Polls that began before assignment or an already processed poll are ignored. Initially unbound workers have 30 seconds to report a verified session on the same agent and pane. Timing begins only when that session is observed working. A blocked or stopped first sight, a missing identity, a new assignment, unhealthy polling, time reversal or a gap over 30 seconds supplies no duration.
- `sessionSample` shows the latest eligible provider request sample seen while observing that session. Inputs include cache reads and Claude cache creation. Codex uses last-request counts. The sample is a gauge, not a sum, a bill or proof that a request belonged to a particular task. Missing samples are null, including Antigravity and records indexed after the observation closed.
- The observations do not affect delivery, scheduling, approval, worker identity or review depth.

### Provider headroom

Each snapshot and the `op:"health"` reply carry `usage`, one entry per provider:

- Codex: the newest `rate_limits` event in `~/.codex/sessions/YYYY/MM/DD/*.jsonl`, ranked by event timestamp across recent rollouts selected by file modification time (a resumed thread writes to the folder of its first day).
- Claude: `claude -p "/usage" --output-format json` in the background, at most every 5 min. It falls back to `~/.config/agent-manager/usage/claude.json`, which the status line script writes.
- Antigravity: `agy -p "/usage" --output-format json`, at most every 5 min. Headroom uses the Gemini group only.
- A reading older than 2 h is stale. `headroom` is 100 minus the highest used percent of a window that has not reset (null when unknown or stale). Dispatch routing (`shared/usageScore.ts`) uses time-aware sustainable pace (`remaining / (time_left / window_len)`) weighted by 5h availability, keeping `<10%` on any live window as the hard floor.
- A sign-in problem sets `authError`, and Main gets one alert per episode.

## Status values

- herdr agents: `idle`, `working`, `blocked` (shown as "needs input"), `done`, `unknown`, from herdr.
- Antigravity app: `idle` or `working` from its run state; idle for more than 10 min shows as `recent`.
- Claude and Codex apps report no run state: `active` means activity in the last 10 min, `recent` means older.

## Change this repository

Layout:

- `server/`: the server. `main.ts` (refresh loop, routes), `registry.ts` (SQLite registry, reconcile), `dispatch.ts` (workers), `actions.ts` (the `/api/act/*` endpoints that the skill uses), `health.ts` (worker events, notices), `herdr.ts` (herdr socket client), `usage.ts`, `sources/` (one reader per desktop app).
- `web/`: the page (React, Vite).
- `shared/`: types and place logic used by both.
- `plugin/`: the skill and the Antigravity plugin (`plugin.json`, `hooks.json`, `hooks/`).
- `scripts/`: `skill.ts` (installer), `inbox-hook.ts`, `statusline.ts`.
- `test/`: Vitest tests. `docs/`: design notes and plans. [PLAN.md](PLAN.md) is the early design, not the current app.

The desktop-app readers use private, undocumented local files. An app update can break one. Each reader is one file in `server/sources/`; when one fails, the others still show.

Commands:

```bash
npm run typecheck
npm test
npm run dev:web   # Vite with hot reload; run npm start in another terminal
```

### Choosing tests during implementation

Authors and workers run the related tests while they develop and after each fix. For example, after a layout fix run the affected view tests. For UI changes also exercise the affected flow in a browser at relevant wide and narrow widths, including recovery (for example, tidy the map, then restore it).

GitHub Actions runs the full check once for the PR. Do not run the full suite locally only to repeat it. Run it early when it helps to find a problem, for example with shared code, database changes, shared fixtures, test configuration or an uncertain impact, and give the reason. If you change `package.json` or `package-lock.json`, say so in the PR, because a deployment needs the matching dependencies.

A green check does not replace any selected review or the user's decision about a sensitive one.

### Rules

- Node 24 or later (TypeScript type stripping, `node:sqlite`).
- Do not modify existing tests without the user's permission. Put new tests in new files.
- Do not change API names or parameters, and do not migrate registry data without the user's permission.
- Work on a branch and open a pull request. Only Main merges, as [described above](#change-this-repository-through-a-pull-request). If another agent may use the main checkout, work in your own git worktree.
- Restart the server only with `scripts/restart-server.sh`; do not start it in other terminals. It runs `$AM_SERVER_DIR` (default `~/agent_manager-live`, detached at `origin/main`) in one iTerm tab. Use `--dry-run` to preview.
- After you edit the skill, run `npm run skill:install` so that the Antigravity copy updates. Antigravity refuses a skill file over 24,000 bytes.
- If you renumber skill sections, update the references in `server/` (for example `desktopNotice.ts`) in the same change.
