# Phone task and its handback: rules and rehearsal

Status: a rehearsal. `server/taskHandback.ts` holds the rules, and `test/task-handback.test.ts` runs them with simulated events. Nothing calls them. No chat, connection, job, table, route or setting changed.

The file decides what may happen next. It has no clock, storage, network or provider. An adapter reports an event, stores the returned state, and then carries out the returned effects. Its names are internal. The format between machines belongs to the shared Hub pilot contracts.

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

**Storage.** Keep this state in a file of its own. A new table in the Hub registry, or a row in its workflow or notice tables, makes a later pairing fail (`server/offlineHubIdentity.ts`, `server/hubWorkstreams.ts`).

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
- **Running the same work again.** A deliberate rerun of an ended job needs a new task. There is no answer yet by which the user can allow one within the same task.
- **Two tasks.** One task does not know the jobs or limits of another. Before a real submission, the adapter must also compare the work with every other task of the project.
- **Approvals.** They have no end date, and an earlier decision of the user needs a trusted source that the adapter can check.
- **Not verified.** Free capacity on the Hub, unattended sign-in of a provider, and SSH access without a prompt.
