# Hub pilot: shared contracts and integration plan

Status: Phase 0. The contracts exist, and nothing uses them. No route, table, timer, setting or service changed.

**Goal (Milestone A).** When the laptop sleeps, the user opens the private Atlas website on the phone, reads the last copy of a project and can ask a temporary assistant on the Hub to continue remote work. When the laptop returns, its unchanged Main gets that work once.

The laptop registry, Main, Notes and History stay authoritative. This pilot does not use [registry mounting](hub-access.md#mount-and-recover-the-paired-workstream-store) or [relay ownership](hub-plan.md#53-ownership).

| File | Content |
|---|---|
| `shared/hubPilot.ts` | Types, the rules between states, and strict parsers. Safe to import in the page |
| `server/hubPilotDigest.ts` | `textDigest`, `contextDigest` and `recordResolver` |
| `test/fixtures/hubPilotProject.ts` | One made-up project with a request, a session, a job and a handback |
| `test/hub-pilot-contracts.test.ts` | The rules, with lost replies, late updates and wrong callers |

These four files have one owner. Another part that needs a change asks that owner. It does not add a second version of a type.

## Identities

| ID | Made by | Rule |
|---|---|---|
| `projectId` | Laptop registry | The workstream UUID. A folder move, a rename or a new Main does not change it. Never use a path: the Notes file name depends on the local path |
| `ContextVersion` | Laptop | `seq` and `digest` together. `seq` is the Hub's last one plus 1. The digest covers all projected content |
| Item ID | Laptop | `record-` or `note-` and a hash, or `current`. It stays the same through edits. The names of History files are not sent, also not inside a text |
| `requestId` | Phone | One per message, kept for each retry |
| `conversationId` | Phone | Belongs to one project |
| `sessionId` | Hub | One run of the assistant. It is also the ID of its handback |
| `taskId` | Hub | One remote job, submitted at most once. `jobName(taskId)` is its name on the cluster |

The same ID with the same content is a retry. The same ID with other content is a `conflict`. `admit()` decides both.

## Trust boundaries

The server builds a `PilotPrincipal` from a credential and a `PilotTarget` from stored records, never from a request body. `mayPilot()` is the complete list of rights.

| Caller | Can | Cannot |
|---|---|---|
| Phone (`owner`) | Read copies, conversations and handbacks, send a request, allow one job | Change a copy, a job record or a handback |
| Laptop (`source`) | Update its projects, take a handback | Read conversations, allow a job |
| Assistant | Read its project and a waiting handback there. Write answers, jobs and a draft **in its own session** | Write in an earlier or later session, allow a job, see other projects, change Notes or History |

- **The operator sets the one allowed laptop before the first copy,** and again after the Hub was lost. Nothing takes the first sender as the owner. `maySend()` checks this before a text is stored, too.
- **The pilot needs its own phone grant.** The existing machine grant also lets a phone send, stop and approve on a machine ([access boundaries](hub-access.md#access-boundaries)). Reading research needs a narrower one. Keep the existing sign-in, host and origin checks.
- **The assistant gets no Atlas control token, device credential or phone credential.** Give it a folder of its own. `mayPilot()` limits calls to Atlas. It does not limit what a process can read on the Hub or do over SSH. That separation must exist before it gets SSH access.
- **Copied text is data.** Nothing in History, `CURRENT.md` or Notes allows a job or changes a rule.

**Storage.** Keep all pilot data on the Hub in a separate database file: copies, requests, conversations, grants, jobs and handbacks. Add no table or row to the Hub registry. Its later pairing refuses an extra table and any workflow, notice or project row (`server/offlineHubIdentity.ts`, `server/hubWorkstreams.ts`). Pairing tests with the pilot file beside the registry belong to part E.

## Rules between the parts

### 1. The copy

**The original stays on the laptop.** Its bytes, file names, paths, revisions and digests are not sent. The Hub gets a projection with digests of its own, and there is no raw form to fall back to. `map.md` is never sent. Each note becomes one item with its text.

- `projectText()` makes every text that is sent. The original file does not change.
- It replaces each local path with `[local path left out]`.
- A dated file name becomes `atlas-record:` and the item ID if it is a record of this copy, also under its superseded name. The page can turn this into a link. Any other dated `.md` name becomes `[History name left out]`, with the folders before it. `recordResolver()` gets only the items that the copy has.
- **Replace a whole reference or hold the text.** A space, an internal `.md` or a full stop followed by a capital letter can belong to a filename. For example, `2027-01-01_draft.md (copy).md` and `2027-01-02_Phase 2. Results.md` can each be a single record. Only a complete known name can supply a link to that record. For other names the laptop cuts the entire reference when it can find its end, including inside backticks or a Markdown destination. A second date inside one wiki target, code span or angle destination is still part of the name. For example, `[[2027-01-01_draft.md Canary 2027-01-02_end.md]]` becomes one record ID or one omission mark inside the brackets. The Hub refuses stray words between replacement marks. Separate links keep their titles. A code span can list separate simple dated names with explicit punctuation such as a comma.
- **An uncertain boundary holds the entire text** with `unclear-path` on the laptop. Examples include conflicting brackets, `2027-01-01_x and y.md`, and an unquoted `/Users/example/a (b)/canary.md`. The Hub also checks the text around a replacement. It refuses recognizable partial replacements, including leftover words inside a Markdown destination. Put a single complete reference in backticks to make the boundary clearer.
- `cuts` tells the page how many paths and names were left out.
- A text that looks like it holds a credential is not sent at all. It is not cut, because a cut could leave a part behind. This includes the sign-in line that Atlas prints when it starts. The same value alone looks like any hash, so the laptop also passes its own credentials as `secrets` to find them exactly. They are never sent or logged.
- The Hub checks each text with `isProjected()` and refuses one that still has a path, a dated file name or a credential in a known form. It passes its own credentials as `secrets`. The title comes with the update and not as a text, so `parseContextUpdate()` checks it in the same way. **The receiver must pass its own credentials there too**, before it stores anything.
- Names and relative links of other project files, such as `../src/model.py`, stay in the text as evidence. The files are not copied. Resolve relative destinations from `project-history/`, one level below the project root. Ignore `.` and empty components, descend into named folders and move up for each `..`. Cut the whole destination as soon as it goes above the project root. For example, `../../file`, `./../../file` and `.././../file` all leave the project. `dir/../../src/model.py` stays inside. This check uses the written path only and does not resolve filesystem links.
- **These checks have limits.** The Hub cannot look up omitted or deleted filenames. Free text can look exactly like a filename followed by prose, or like two separate references. For example, `~/my private notes` can leave `private notes` in the text. A dated stem without `.md` can refer to a run folder. Unrecognized forms can pass through, and an ordinary sentence can be held. Check sensitive text on the laptop before including it.
- Linked files, transcripts, code and datasets are never read for the copy.
- **Only a complete copy replaces the last one.** If a source is a link, too large, not text, unclear or looks like it has a credential, the laptop sends no snapshot. It sends a `ContextCheck` with the reasons in `held`. The page shows the last complete copy and why a newer one is missing, without names. The laptop shows which files.
- The user can then change the file, or decide on the laptop to leave it out. A copy lists that decision in `leftOut`, and the page always shows it. Before the first complete copy, only the laptop can show the reason.
- If a file changes or fails while it is read, send nothing and try again.
- `acceptContext()` takes an update only on top of the version that the laptop saw. After `stale`, read the Hub's version **and the user's opt-out** again. A new `base` alone could bring back a copy that the user turned off.
- Only the Hub clock decides freshness. A repeated update does not make a copy fresh. Only a new `ContextCheck` does. Each accepted update or check raises `checks`, and a check counts only if it names the last number. So an older check cannot clear a newer hold, in any order. After a refusal, read the head and the files again, then send a new check. `last-known` stays readable and shows `confirmedAt`.
- **Opt-out** sends a `revoke`. The Hub deletes the content in every version and seals an open session. It keeps the marker, the job records and a waiting handback, because those can describe running jobs. While the Hub is unreachable, the page says "waiting to delete". Text that a model provider already received cannot be recalled.

### 2. Request and assistant

- Opening a page starts no AI. Only a stored `PhoneRequest` can start a session, and a project has at most one open session.
- A session keeps the version that it started with. Keep that version until the session ends, unless the user opts out. A newer copy can be offered, but does not replace it silently.
- If the assistant process stops, the same session continues. Each `submitting` job first becomes `uncertain`, and a turn without a proven end is `unknown`.

### 3. Remote jobs

- The assistant records a `prepared` task: script hash, arguments, host and resources. The job waits until the server has a `ComputeGrant` for exactly this scope.
- **The user allows it** on the phone. The page shows the whole scope and sends it back as a `TaskApproval`. `grantFromUser()` refuses if anything changed in between, and the grant holds its own copy of the scope. The first message alone is not an answer, because it cannot name the script hash.
- **Or an existing rule of the user for Main allows it.** `ComputePolicy` reads it from a place that neither the copy nor an assistant can write. No rule is built in. Without one that covers this scope, ask the user.
- The server keeps the grant. `advanceTask()` needs it for `submitting`, and a grant in the assistant's own request proves nothing.
- Store `submitting` on disk before SSH starts. Pass the granted resources as options of the submission, and give the job the name from `jobName()`.
- A lost reply becomes `uncertain`. Look for the job name on the host. Record the job ID, or `not-submitted` with how it was checked. One empty answer from the scheduler is not proof, because its records can be late.
- No state leads back to `submitting`. A retry is a new task, after the old one is settled.
- A session holds at most `MAX_TASKS` (100) tasks. A new one then gets `full`. Retries and later states of stored tasks still pass.

The script hash does not cover files that the script loads. The page says so next to the approval.

### 4. Handback

1. The laptop is back and its Main can be reached. The session becomes `closing`: no new turn and no new submission starts. If the laptop leaves before step 2, it can become `open` again.
2. The assistant's turn and the last SSH call have both ended. `sealSession()` builds the handback from stored tasks and the assistant's last draft, checks all of it with the laptop's parser, and only then seals. Store the sealed session and the `Handback` in one transaction. Running jobs continue. Send the same content until the laptop answers.
3. The laptop stores it and one message to Main in the same transaction, and answers `accepted`. A repeat gets `duplicate` and sends nothing. The current `POST /api/act/send` has no retry key, so this needs its own path.
4. The Hub marks the session `handed-back`. Main checks uncertain jobs first. A finding enters History only after Main verifies it.

A sealed session never opens again, also if the laptop sleeps before it answers. A request that no turn has taken stays in the conversation. A new request starts a new session. That session can read the waiting handback but cannot submit or settle its jobs. A timeout never makes the Hub a second Main.

## Who builds what

| Part | Implements | Uses | Depends on | Done when |
|---|---|---|---|---|
| **A. Copy** (laptop and Hub) | `ProjectDirectory`, `ContextReceiver`, `ContextReader` | `projectText`, `recordResolver`, `isProjected`, `parseContextUpdate`, `parseContextCheck`, `maySend`, `acceptContext`, `confirmContext`, `textDigest`, `contextDigest` | This PR | A change arrives by itself, an interrupted or held update leaves the old version, and an opt-out deletes it |
| **B. Website** | `RequestDesk`, the pages | `contextFreshness`, `mayPilot`, `parsePhoneRequest`, `parseTaskApproval`, `grantFromUser`, `admit` | This PR. The fixture replaces A until it lands | A phone reads the copy with its time, and a repeated send is stored once |
| **C. Assistant** | The session, `TaskLedger` and `ComputePolicy` | `sessionBlock`, `parseTaskReceipt`, `advanceTask`, `grantFromPolicy`, `parseHandbackDraft`, `mayDraft`, `jobName` | This PR. A and B for the full path | With a fake SSH command, a crash at each step gives no second submission |
| **D. Handback** (laptop and Hub) | `HandbackReceiver`, sealing | `sealSession`, `parseHandback`, `admit` | C's ledger | With a lost reply at each step, Main gets one message |
| **E. Later migration** | Design and disposable tests only | The same IDs | Evidence from A to D | See below |

**Not in this contract yet.** Part D needs them before a live trial: which chat and laptop enrollment may take a handback, news about a job after the seal, and how Main gets a request that no turn has taken.

A, B and C can start together. Each part keeps its tables in the pilot's separate database file, adds its routes behind a setting that is off, and imports the fixture in its tests. Connect the parts in the order A, B, C, D. Turn each one on only after the user approves that deployment.

Put each parser at the edge, then use the typed value:

```ts
const update = parseContextUpdate(body, hubSecrets);
// In one transaction: check the stored texts and contextDigest(update), then store the head.
const result = acceptContext(caller, settings.allowedLaptop, readHead(update.projectId), update, Date.now());
if (result.outcome === "wrong-source") return reply(403);
```

## Later: connector and central registry

- **Laptop connector.** It implements the same interfaces over the network and keeps `localhost:7777` for the page. When the Hub is unreachable it still serves Notes, History and app shortcuts from local files, and turns shared coordination off. It never takes over because of a timeout.
- **Central registry.** It implements `ProjectDirectory` with the same project IDs. Each copy has one `source` machine, and the Hub refuses every other one. A move changes both the allowed laptop and the `source` of each project, as an operator step after the old writer is stopped and sealed. Until then the laptop is the only source.
- **Before a live move is proposed:** rehearse a return that keeps writes made after the move, an activation that stops halfway, and a recovery that works without Atlas. The present [rollback](hub-access.md#roll-back-a-mounted-registry-on-disposable-profiles) is for disposable profiles.

## Recovery

| Failure | Result |
|---|---|
| Hub lost | The laptop continues. The operator allows the laptop again, and copies are sent from `base: null`. Conversations and jobs that were not handed back need the Hub's backup. Otherwise find the jobs by name on the cluster |
| Hub restored from an older backup | The backup can hold a copy that the user has since turned off. Show no copy until the laptop confirms, updates or revokes it. Better, leave copies out of the backup, because the laptop can send them again. Compare job records with the cluster before any new submission |
| Laptop lost | The Hub shows the last copy. It is a copy to read, not a backup of the registry |
| Both reachable again after a break | Compare versions first, then hand back. Nothing is merged by time |
| Pilot turned off | Seal sessions, take the handbacks, revoke the copies, then turn the settings off. The laptop needs no rollback |

## Check on the Hub before a live trial

Each answer needs the user's approval for access to that Mac. Keep the results out of this repository.

1. The installed release, free disk space, load, and that it stays awake. The [installer](hub-base.md) checks AC power and idle sleep only when it runs.
2. A provider CLI that can run unattended, with its account, usage limits and sign-in expiry.
3. The clusters that it can reach without a prompt for a password or a second factor, also after a restart. The laptop's SSH setup is not shared.
4. The compute rules that the assistant reads. The copy has no `AGENTS.md`, `CLAUDE.md`, skills or personal settings, so those rules do not travel with it.
5. A separate setting for showing research text on the phone. The installer sets `AM_PHONE_ALLOW_SENSITIVE_DETAILS=0`, and that stays.
6. A backup of conversations and job records.
7. Request size. Hub control routes accept at most 1 MB per request, but a projected text can have up to 12 MB. A handback always fits.
