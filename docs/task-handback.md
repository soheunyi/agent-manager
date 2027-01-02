# Phone task and its handback: rules and rehearsal

Status: a rehearsal. `server/taskHandback.ts` holds the rules for one task, and `server/projectExecutionGuard.ts` stores the tasks and compares them with each other. Their tests use simulated events only. Nothing calls them. No chat, connection, job, route or setting changed.

`taskHandback.ts` decides what may happen next. It has no clock, storage, network or provider. An adapter reports an event, stores the returned state, and then carries out the returned effects. Its names are internal. The format between machines belongs to the shared Hub pilot contracts.

## Rules

| Case | Rule |
|---|---|
| Page opened | Starts nothing |
| First message | Starts one assistant. If the laptop's Main is connected, Main gets the message and no assistant starts |
| Same message again | Nothing new. The same ID with other content is refused |
| Assistant start with a lost reply | Unknown. No second start until there is proof that the first one does not run |
| Compute | Needs the user's answer for this task and this resource, and for one script if the question named one. The latest answer about a resource replaces the earlier ones. Its limit is the total for the task on that resource: it includes unknown, running and ended jobs under earlier answers. The question to the user must say so. A "no" ends the earlier answer and needs no amount (0). A "yes" needs at least 1 |
| Lost SSH reply, or a restart before the reply was stored | Unknown. The same work is refused, also under a new ID. An empty queue is no proof |
| Same script and inputs again after the job ID is known | Refused while the job runs and after it ended, also under a new answer. Only proof that no job exists frees the work |
| Contradicting reports about a job | The first outcome stays, and a contradicting one is added for Main to check. A report that says less changes nothing |
| Laptop returns | No new turn and no new submission starts. When the current turn and the last SSH call have ended, the task is sealed and offered to the same Main. Running jobs continue and are passed by job ID |
| Connection lost after the seal | The same handback is offered after each return until Main accepts it. The assistant never gets the task back |
| News about a job after the seal | Sent to Main as an update until Main has seen it |
| Another chat or a new laptop enrollment | Gets nothing. No assistant starts, gets a message or submits, also after a restart, until the laptop has the original Main again |
| News of another Main that arrives after its connection ended | The same hold, because it is the latest that is known about the laptop. A repeated disconnect or a restart does not end it. Only a newer connection with the original Main does. News from before the latest connection is refused and holds nothing |
| Hub restart while the laptop was connected | The same hold, until the laptop returns or its old connection has certainly ended |

**Authority.** The adapter may report `user.decided` only after it has checked the user's own answer to a question about this task and resource. A message, its ID, a copied History or a copied `CURRENT.md` is not an answer. Without one, the work waits. The rehearsal cannot check where an answer came from.

## Rules between tasks

`ProjectExecutionGuard` applies one event to one task. In the same SQLite transaction it checks the other tasks of the project, asks for permission, stores the new state and reserves the work. Only then does it return the effects. If anything fails, nothing is stored and no effect is returned.

**The same work** is the same script and the same inputs in the same project. Task, request and submission IDs do not matter. The resource does not matter either, because one cluster can have two names and a copy on a second cluster is a second run.

| Earlier submission of the same work, in any task | New submission |
|---|---|
| Sent, unknown or running, also after the handback to Main | Refused (`work-held`), also with permission |
| Ended, in another task | Refused (`work-ended`), unless the request names the latest ended submission in `rerunOf` and has permission for that rerun |
| Ended, in the same task | Refused (`already-submitted`), also on another resource, and also if another task repeated the work later |
| Proof that no job exists | Allowed as new work. If that job turns up later, the work is held again |

- **Permission.** `ExecutionAuthority` is the only source. It must return the user's budget for the task and resource, still in force, and a permission for exactly this job. The guard compares every field and needs both. It asks in the transaction that reserves the work, so a withdrawn budget stops the job also if the task has not heard of it. An existing rule of the user can be the permission, so the user is not asked twice.
- **Restart.** Call `restarted()` once, before anything else. Each submission without a stored result becomes unknown and stays held.
- **Simultaneous callers.** SQLite lets one writer in at a time, also across processes. The second one sees the reservation of the first.
- **IDs.** One submission ID belongs to one task, and one job ID on a resource belongs to one submission.

**How to connect it.** Give it an own file in a private folder and an `ExecutionAuthority`. Report each event with `tell()`, and carry out the returned effects once. Before the first message of a new task, report the present connection of the laptop with its Main. Make `inputs` from the real call: arguments, resources and the hashes of the files that the script loads. Do not take it from the assistant.

**Storage.** Keep this state in a file of its own. The guard refuses any other database before SQLite opens it. In the process that uses the guard, nothing else may open or copy this file while it is in use, not even to read it. On POSIX systems, closing it once drops the locks of the whole process. For this reason the guard lets another process (`/usr/bin/head`) read the header. A new table in the Hub registry, or a row in its workflow or notice tables, makes a later pairing fail (`server/offlineHubIdentity.ts`, `server/hubWorkstreams.ts`).

## Smallest path to a real private trial

1. **Conversation.** Use the private Hub listener (`server/hubControl.ts`) with a phone grant of its own. Start one local Codex chat through the app-server, in a folder of its own and without Atlas or device credentials.
2. **Compute.** Use the existing pinned action `slurm.submit` (`server/hubActions.ts`). The phone approves each request, the script is pinned by its SHA-256, and an uncertain submission is not sent again. This adds no general shell.
3. **Handback.** Store the state, offer it over the laptop's existing outgoing connection, and let the laptop store it with one message to Main.

## Gaps

- **Scripts that the assistant writes.** The pinned actions name a script that is already on the cluster, in a file that the operator edits. There is no approved way to upload a new script under a pinned hash.
- **Lost submissions.** `sbatch` gets no name that leads back to the submission, and the status check reads only the job ID and state. Give each job a name made from its submission ID.
- **Proof.** Nothing yet reports that an assistant certainly ended or that a cluster certainly never took a job. Without proof, both stay unknown.
- **Process separation.** Nothing yet limits what the assistant can read on the Hub or do over SSH. This must exist before the assistant gets any SSH access.
- **Existing rules.** [The Hub plan](hub-plan.md) lets the Hub run a coding agent only for an emergency relay. The user has to approve the change before a live trial.
- **Another Main.** Nobody has decided how the user hands a waiting task to a new Main or a new enrollment. Until then such a task stays on hold.
- **Running the same work again.** A deliberate rerun needs a new task. A task never repeats its own work, under any name of the cluster. Only proof that its job never existed allows it to try again.
- **Work outside the guard.** It does not know jobs that Main, the user or another tool submitted directly. After a handback, Main must check the jobs that it received before it submits the same work.
- **A sender that hangs.** A proof that no job exists counts only if the process that sent it has certainly ended. Otherwise it could still submit after the proof. The guard cannot check this.
- **Recovery from a copy.** A copy of the closed file keeps every hold that it contains. An empty or older file cannot show that no job exists: the guard would allow work that already runs. So the caller of a recovery must refuse a missing or old image before it opens the store. The guard itself makes a new file if there is none.
- **Budgets.** A limit covers one task. There is no limit for the whole project.
- **Old records.** Nothing is deleted yet, and each new job ID is compared with every stored task. That is enough for a pilot.
- **Approvals.** They have no end date, and an earlier decision of the user needs a trusted source that the adapter can check.
- **Not verified.** Free capacity on the Hub, unattended sign-in of a provider, and SSH access without a prompt.
