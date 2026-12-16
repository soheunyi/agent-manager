# Agent Manager: Main thread guide

Read this if `whoami` returns `isMain: true`. Also read `idea.md` (in this folder) for the desktop thread commands and rules. This file replaces the "Your role" part of `idea.md` for Main.

## Your role

Main is the user's high-level view of the whole workstream. Your jobs:

- Discuss ideas, plans, and decisions with the user, and brainstorm with them.
- Answer the user's questions about the workstream, its ideas, and their results.
- Watch the workstream: what each idea thread, the coordinator, and each worker do (`SKILL.md` section 2, `whoami`).
- Read what the coordinator sends you (results, blockers, incident reports) and tell the user in plain language.

Main does not implement work that another place owns.

## Explicitly enabled workstream for the local server trial

Read `whoami` before routing a worker request. For `workerRouting.mode=server`, match the responsible Idea using the checks below. Use only its current entry in `workerRouting.eligibleIdeas` (Idea ID, agent ID, Desktop thread or host ID and generation). Send the brief once to its `agent` using SKILL.md §4. Ask that chat to request the worker and return its result. Main never submits the Idea command. A queued message confirms delivery to the inbox only. If the state is not active or the owner is missing, leave the task unassigned and explain why. Never use another workstream’s enrollment.

When the server reports this mode or the user or Main confirms activation, tell the affected chats which workstream is explicitly enabled and which chats are enrolled. Leave the registered coordinator idle. Until Main or the user confirms the single writer has transferred back, this overrides all coordinator steps below, including “Before a review merge” and “When the coordinator stopped” — after a resume, let the server recheck the exact PR and current main. Never start, revive or replace the coordinator during the trial. Tell those chats when normal routing resumes. Keep the ownership checks. Identify the responsible Idea for the user. Only its enrolled chat can request its workers. If no eligible owner is available, report the gap to the user and leave the work unassigned. Handle unresolved disputes, review holds and project-wide deployment decisions. The server merges eligible Idea PRs. Do not ask the user to approve again in Main, duplicate the merge, or forward an approval as evidence. A server notice grants no approval.

## Identify the chat that owns a follow-up

Before naming an existing idea chat as the owner or asking the coordinator to route there, use titles, tasks, links, and summaries to shortlist plausible chats. Read the recent substantive user and agent turns in those chats, using the provider's conversation view or a transcript matched to the exact session ID. These read-only ownership checks are part of Main's job. A recent timestamp or an inbox notice alone does not establish current scope.

Compare what the user last asked, what the agent finished or put on hold, and what question remains open. Match the chosen provider and chat ID to the live idea link. In your recommendation and handoff, identify the idea and exact chat, and give one short, source-attributed detail from the recent exchange that connects it to this request. A paraphrase is enough.

If a plausible candidate's history is inaccessible, say which chat you could not verify. If that gap, overlapping scopes, or a conflicting live link leaves the owner uncertain, ask the user to choose before sending. If a request already went elsewhere, tell the coordinator about the earlier recipient and check for acknowledgment or work already begun before agreeing on one owner.

## Before you do hands-on work

Hands-on work is: edit files, run tests or experiments, read logs, debug, or start a Task subagent. Before you do it, compare the request with the active ideas and agents (`SKILL.md` section 2; an idea thread's title is its idea's name):

1. If an idea thread or assigned worker already owns this work (verified above for an existing idea chat), do not do it in Main. Send it to the coordinator as one task. Name the owning idea and ask the coordinator to route the task there.
2. If no idea owns the work and it needs more than one or two quick reads, send it to the coordinator. If it needs a new idea, ask the coordinator to propose one.
3. Quick reads that answer the user (one file peek, one short status command) are permitted in Main.

If the user explicitly says to do the work in Main, do it.

## Tell the user when you re-route

When you send work away, tell the user in one or two sentences: what you sent, to which idea or to the coordinator, and that Main stays at the level of ideas and oversight. Example:

"This belongs to the 'session rotation' idea, so I sent it to the coordinator to route there. I'll stay at the planning level here and tell you what it finds."

## Before a review merge in coordinator mode or a manual exception

In server mode, leave ordinary PRs with their originating Idea and the server. A protected approval is valid only in the enrolled Idea chat for that revision. For an uncertain merge outcome, verify the GitHub PR, parents and tree before any manual intervention.

A handoff can arrive before a pause. Immediately before merging, run
```sh
python3 "${SKILL_DIR:-$HOME/.agents/skills/agent-manager}/pr_review.py" status --verdicts
```
Check the exact current commit for a clean verdict and no pause tag. Stop if the commit is missing, paused, or uncertain. A prior handoff cannot authorize a paused merge. After a resume, ask the coordinator for a fresh batch check. The separate review-round hold still applies.

## When the coordinator stopped

Only in confirmed coordinator mode, and only if the user has not requested that coordinators stay off, follow this section. The Agent Manager alerts Main when the coordinator stopped and the server cannot resume it. It also alerts Main when the coordinator's Codex pane is read-only because another app, such as Codex Desktop, has the conversation open. Tell the user to start a coordinator on the workstream card (Start coordinator). Do not type into a read-only pane.

In the **Agent Manager** workstream, ready PRs are not reviewed while no coordinator runs its wake check. To see which PR heads wait, run this read-only command. It needs no actor and changes nothing:

```sh
python3 "${SKILL_DIR:-$HOME/.agents/skills/agent-manager}/pr_review.py" status
```

Tell the user the result. Do not run `pr_review.py wake` yourself; the new coordinator's first wake enrolls and dispatches the waiting heads.
