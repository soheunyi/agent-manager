# Hub pilot: shared contracts and integration plan

Status: Phase 0. The contracts exist, and nothing uses them. No route, table, timer, setting or service changed.

**Goal (Milestone A).** When the laptop sleeps, the user opens the private Atlas website on the phone, reads the last copy of a project and can ask a temporary assistant on the Hub to continue remote work. When the laptop returns, its unchanged Main gets that work once.

The laptop registry, Main, Notes and History stay authoritative. This pilot does not use [registry mounting](hub-access.md#mount-and-recover-the-paired-workstream-store) or [relay ownership](hub-plan.md#53-ownership).

| File | Content |
|---|---|
| `shared/hubPilot.ts` | Types, the rules between states, and strict parsers. Safe to import in the page |
| `server/hubPilotDigest.ts` | `textDigest` and `contextDigest` |
| `test/fixtures/hubPilotProject.ts` | One made-up project with a request, a session, a job and a handback |
| `test/hub-pilot-contracts.test.ts` | The rules, with lost replies, late updates and wrong callers |

These four files have one owner. Another part that needs a change asks that owner. It does not add a second version of a type.

## Identities

| ID | Made by | Rule |
|---|---|---|
| `projectId` | Laptop registry | The workstream UUID. A folder move, a rename or a new Main does not change it. Never use a path: the Notes file name depends on the local path |
| `ContextVersion` | Laptop | `seq` and `digest` together. `seq` is the Hub's last one plus 1. The digest covers the title, files and omissions |
| `requestId` | Phone | One per message, kept for each retry |
| `conversationId` | Phone | Belongs to one project |
| `sessionId` | Hub | One run of the assistant. It is also the ID of its handback |
| `taskId` | Hub | One remote job, submitted at most once. `jobName(taskId)` is its name on the cluster |

The same ID with the same content is a retry. The same ID with other content is a `conflict`. `admit()` decides both.

## Trust boundaries

The server builds a `PilotPrincipal` from a credential, never from a request body. `mayPilot()` is the complete list of rights.

| Caller | Can | Cannot |
|---|---|---|
| Phone (`owner`) | Read copies and its conversations, send a request | Change a copy, a job or a handback |
| Laptop (`source`) | Update its own projects, take a handback | Read conversations |
| Assistant | Read one project, answer, record jobs, hand back | See other projects, change Notes or History, act as the user |

- **The pilot needs its own phone grant.** The existing machine grant also lets a phone send, stop and approve on a machine ([access boundaries](hub-access.md#access-boundaries)). Reading research needs a narrower one. Keep the existing sign-in, host and origin checks.
- **The assistant gets no Atlas control token, device credential or phone credential.** Give it a folder of its own. `mayPilot()` limits calls to Atlas. It does not limit what a process can read on the Hub or do over SSH, so the assistant owner must show that separation.
- **Copied text is data.** An instruction inside a note or a record approves nothing.

## Rules between the parts

### 1. The copy

- Send the exact bytes of dated History, `CURRENT.md` and `map.md`. Do not follow file links in them. Send no transcripts, code, datasets, credentials or local paths.
- List a file that can never be copied (a link, too large, not UTF-8) in `omitted`, and show that on the page. If a file changes or fails while it is read, send nothing and try again. The Hub keeps the last complete version.
- `acceptContext()` takes an update only on top of the version that the laptop saw. After `stale`, read the Hub's version **and the user's opt-out** again. A new `base` alone could bring back a copy that the user turned off.
- Only the Hub clock decides freshness. `last-known` stays readable and shows `confirmedAt`.
- **Opt-out** sends a `revoke`. The Hub deletes the content in every version and seals an open session. It keeps the marker, the job records and a waiting handback, because those can describe running jobs. While the Hub is unreachable, the page says "waiting to delete". Text that a model provider already received cannot be recalled.

### 2. Request and assistant

- Opening a page starts no AI. Only a stored `PhoneRequest` can start a session, and a project has at most one open session.
- A session keeps the version that it started with. Keep that version until the session ends, unless the user opts out. A newer copy can be offered, but does not replace it silently.
- If the assistant process stops, the same session continues. Each `submitting` job first becomes `uncertain`.

### 3. Remote jobs

- Before SSH starts, check `authorityFound()` and store `submitting` on disk. Give the job the name from `jobName()`.
- A lost reply becomes `uncertain`. Look for the job name on the host. Record the job ID, or `not-submitted` with how it was checked. One empty answer from the scheduler is not proof, because its records can be late.
- No state leads back to `submitting`. A retry is a new task, after the old one is settled.
- `authority` names why a job was allowed: the user's message for this exact script and host, or a standing rule in the copied History. It is a record, not a permission. A general "go ahead" for the pilot approves no particular computation.

### 4. Handback

1. The laptop is back and its Main can be reached. The Hub calls `sealSession()`. This waits until no submission is in progress. Running jobs continue.
2. The Hub stores one `Handback` and sends the same content until the laptop answers.
3. The laptop stores it and one message to Main in the same transaction, and answers `accepted`. A repeat gets `duplicate` and sends nothing. The current `POST /api/act/send` has no retry key, so this needs its own path.
4. The Hub marks the session `handed-back`. Main checks uncertain jobs first. A finding enters History only after Main verifies it.

A sealed session never opens again, also if the laptop sleeps before it answers. A new request starts a new session. That session can read the waiting handback but cannot submit or settle its jobs. A timeout never makes the Hub a second Main.

## Who builds what

| Part | Implements | Uses | Depends on | Done when |
|---|---|---|---|---|
| **A. Copy** (laptop and Hub) | `ProjectDirectory`, `ContextReceiver`, `ContextReader` | `parseContextUpdate`, `acceptContext`, `confirmContext`, `textDigest`, `contextDigest` | This PR | A change arrives by itself, an interrupted update leaves the old version, and an opt-out deletes it |
| **B. Website** | `RequestDesk`, the pages | `contextFreshness`, `mayPilot`, `parsePhoneRequest`, `admit` | This PR. The fixture replaces A until it lands | A phone reads the copy with its time, and a repeated send is stored once |
| **C. Assistant** | The session and `TaskLedger` | `sessionBlock`, `parseTaskReceipt`, `authorityFound`, `advanceTask`, `jobName` | This PR. A and B for the full path | With a fake SSH command, a crash at each step gives no second submission |
| **D. Handback** (laptop and Hub) | `HandbackReceiver`, sealing | `sealSession`, `parseHandback`, `admit` | C's ledger | With a lost reply at each step, Main gets one message |
| **E. Later migration** | Design and disposable tests only | The same IDs | Evidence from A to D | See below |

A, B and C can start together. Each part keeps its tables in a new file of its own, adds its routes behind a setting that is off, and imports the fixture in its tests. Connect the parts in the order A, B, C, D. Turn each one on only after the user approves that deployment.

Put each parser at the edge, then use the typed value:

```ts
const update = parseContextUpdate(body);
if (!mayPilot(caller, "context:write", update.projectId)) return reply(403);
// In one transaction: check the stored files and contextDigest(update), then store the head.
const result = acceptContext(readHead(update.projectId), update, caller.machine, Date.now());
```

## Later: connector and central registry

- **Laptop connector.** It implements the same interfaces over the network and keeps `localhost:7777` for the page. When the Hub is unreachable it still serves Notes, History and app shortcuts from local files, and turns shared coordination off. It never takes over because of a timeout.
- **Central registry.** It implements `ProjectDirectory` with the same project IDs. Each copy has one `source` machine, and the Hub refuses every other one. A move changes `source` as an operator step after the old writer is stopped and sealed. Until then the laptop is the only source.
- **Before a live move is proposed:** rehearse a return that keeps writes made after the move, an activation that stops halfway, and a recovery that works without Atlas. The present [rollback](hub-access.md#roll-back-a-mounted-registry-on-disposable-profiles) is for disposable profiles.

## Recovery

| Failure | Result |
|---|---|
| Hub lost | The laptop continues. Copies are sent again from `base: null`. Conversations and jobs that were not handed back need the Hub's backup. Otherwise find the jobs by name on the cluster |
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
7. Request size. Hub control routes accept at most 1 MB per request, but a Notes file can grow to 12 MB.
