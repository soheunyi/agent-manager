# Check a proposed Herdr destination

Run this diagnostic on the destination before considering a CPU task or an emergency relay. It reads the local checkout, a current ownership record and an optional live Herdr pane. It cannot dispatch a worker, send input, change ownership or enable a network listener. The laptop remains the default executor.

## Inputs

Keep the files outside all checkouts. Each file must belong to the current user and have mode 0600. Use a private directory and `umask 077`. Never use a device report or message body as the local configuration. Paths come only from the operator on the destination.

The local binding for a CPU task looks like this. Replace the example values with the registered machine, current identifiers, revision and local paths.

```json
{
  "runner": {
    "machine": "cpu",
    "enrollment": "11111111-1111-4111-8111-111111111111",
    "executor": "22222222-2222-4222-8222-222222222222",
    "herdr": "33333333-3333-4333-8333-333333333333"
  },
  "binding": {
    "machine": "cpu",
    "role": "cpu",
    "worktree": "44444444-4444-4444-8444-444444444444",
    "idea": "55555555-5555-4555-8555-555555555555",
    "generation": 0,
    "revision": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "root": "/work/checkouts",
    "repository": "/work/project",
    "checkout": {"machine": "cpu", "path": "/work/checkouts/task"},
    "branch": "codex/task"
  }
}
```

Use a distinct runner identity for each enrollment, executor lifetime and Herdr instance. A changed identity invalidates previous references. The optional session file contains those same four runner fields at top level plus `pane`, `provider` and `session`. The diagnostic reads that exact local pane twice and checks the provider and session both times. With no session file it skips all socket access.

Obtain the owner record from the trusted hub operator over an authenticated channel immediately before the check. The record contains the worktree ID, idea ID, owner, writableMachine, generation, pending and activeChat fields produced by the relay ownership tool. Use the unmodified record including an explicit `activeChat: null` when unbound. Missing or malformed chat state fails the check. A fresh CPU checkout needs a dedicated branch and the current status record. For a transferred checkout, supply the current acceptance result including its transfer object. In the local binding use `transferId` in place of `branch` and specify the actual machine and role. The hub role always requires a transfer. A cluster is never an eligible destination.

## Run the check

```sh
node scripts/check-hub-dispatch.ts local.json owner.json
node scripts/check-hub-dispatch.ts local.json owner.json session.json
```

Success returns a short JSON result with `checkOnly` set to true. The repository must contain the linked worktree, and the worktree must be inside the configured root after resolving symlinks. Use a clean, full checkout without an operation in progress. Transferred checkouts also need their detached commit, matching relay ref and original private receipt marker. An older receipt without directory identities requires a fresh, verified receive.

A file can go stale after export. These inputs cannot prove live ownership, user authorization, role eligibility, available capacity or delivery. A future runner must authenticate the grant and recheck ownership and session identity at execution time. Never start a job solely from this diagnostic. No remote action API is enabled by it.

## Local device protocol rehearsal

The private listener supports `POST /device/dispatch/v1` and returns 404 unless an operator explicitly injects a dispatch authority into the store. The server startup path never creates that authority. The read-only phone listener has no dispatch route. There is no live executor, credential installer or network enrollment route in this phase.

The tests create two disposable databases, one for the authority and one for the runner's journal. They provide a trusted approval decision locally and inject a fake runner. To reproduce the checks on the laptop, run

```sh
npm test -- test/hub-dispatch- test/hub-relay-dispatch.test.ts test/remote-dispatch-checkout.test.ts
```

Each enrollment is limited to a machine, workstream, CPU or emergency hub role, and specific executor and Herdr instances. The authority stores a hash of the separate runner credential. Requests require the trusted private proxy identity and a dispatch bearer. Browser, reporter and phone credentials cannot claim tasks. A device never supplies a filesystem path, flags, shell command or task brief.

Every request has an operation, a runner reference and a strictly increasing sequence number. A retry uses a fresh sequence and the original task UUID and digest.

| Operation | Effect |
|---|---|
| `poll` | Record hub receipt time and return at most one reserved ID and digest. |
| `claim` | Recheck the reservation and grant. Release the task text once and clear it from the authority record. |
| `begin` | After local preparation, recheck the exact grant, capacity, coordinator and owner. Deny stale claims after 45 seconds. |
| `report` | Record a verified start identity, a pre-start rejection or an uncertain outcome. Repeating the same receipt is safe, even after a confirmed stop. |

The policy must compare an independently approved digest, enrollment, current coordinator and generation, remaining workstream capacity, provider eligibility and current ownership under the authority transaction. An emergency hub transfer additionally requires the selected transfer and accepted generation. Ordinary hub jobs, cluster roles and implicit fallback to another machine are excluded.

For the handoff rehearsal, `createRelayAuthority` shares the disposable ownership database with the relay operator. Each decision reads the current owner and checks for pending transfers in the same write transaction. A database trigger blocks a new handoff for that worktree while the dispatch is reserved, claimed, starting, uncertain or started. The guard survives a restart. Other worktrees remain available. This guard applies only to managed dispatches in the same database. The operator still needs to stop any manual editor before a transfer.

Choose one managed writer per worktree. Bind the receiving desktop chat if it
will edit the checkout. For a Herdr worker, use a separate registered worktree
without a chat binding. The dispatch authority checks the worktree at reservation,
claim and start. The ledger blocks a new binding while the worker holds it.
A different checkout of the same idea remains eligible.

A status result with `dispatchHeld: true` identifies an outstanding worker
reservation. Never start a second editor there. If an older ledger already has
a chat and a worker on the same worktree, `writableMachine` becomes null and
the chat preview reports `dispatch-conflict`. The hub withholds phone sends,
peer deliveries and wakes for this chat. New peer sends from it are blocked.
Already offered or locally buffered messages may still arrive. Other chats
remain available. Keep both editors paused. Verify
the operation ID and digest, then cancel a still unclaimed reservation or
confirm that the claimed worker has stopped before releasing it. Read the
current status and repeat the chat check before resuming. These checks cover
managed launches using the same ledger and stable worktree ID. They do not
change filesystem permissions or stop a process that is already running.

The runner records intent before an effect and keeps only the digest, task ID and receipt in its journal. A missing claim reply, an ambiguous start or a revoked in-flight runner keeps the checkout and its capacity reserved until trusted reconciliation. Cancellation before claim can free an unstarted reservation. A failed network call alone never proves a stop. The runner checks both wall time and elapsed time while waiting for permission to start. A clock rollback or a wait of 45 seconds or more leaves the operation uncertain and prevents the start. After an operator confirms a stop, delayed receipts are checked against the state at release. An exact retry can finish without reclaiming capacity or reopening the checkout. Conflicting receipts remain invalid.

## Runner connection

The optional `dispatchTransport` client connects one runner to the existing endpoint. Supply the exact hub DNS name from trusted local configuration, the dedicated dispatch credential and the registered runner identity. Pass the resulting function to `RemoteExecutor.step`. The normal reporter and server startup paths never construct it.

Each operation uses HTTPS on port 8443 and verifies the certificate for that name. Requests and replies are limited to 64 KiB each. A redirect, timeout after ten seconds, wrong sequence, invalid grant or mismatched receipt leaves delivery unconfirmed. The transport never retries on its own. Inspect the authority and journal before resuming. A pending receipt can be reported again without repeating the start.

Run `npm test -- test/hub-dispatch-transport.test.ts` with OpenSSL on the laptop. The test creates a temporary certificate for a loopback server and uses only synthetic grants and a fake executor. No phone or reporter token can replace the dispatch credential.

## Shared worker limit rehearsal

The optional `createSharedDispatchPool` adapter coordinates new local slots with the remote authority on a single disposable ownership database. It adds a local reservation table and indexes there. Existing startup paths never open this adapter. Do not point the rehearsal at a live registry or ownership database.

When the authority and local coordinator share a machine, pass `localCapacityObserver(registry, coordinator, latest)` as the observation callback. Supply the local snapshot after registry reconciliation and session rotation. Its original generation time sets freshness. Never pass a remote inventory or refresh the timestamp on a cached snapshot.

Open dispatch rows may outlive the sessions they describe. The observer reads stable worker IDs and pane assignments without editing history. It excludes an ended row only after a complete, healthy observation shows the pane empty or occupied by another counted worker in that workstream. A replacement that has not been assigned yet blocks new admissions. The observer also checks the registry against every live local Herdr pane. A read-only coordinator can display as stopped while occupying a live pane. Its display status does not change the count. Stopped rows can age out of the visible list without freeing an unresolved reservation.

The observer returns just the IDs and state needed by the pool. A coordinator on a different machine will need its own authenticated inventory with hub receipt times. A partial or unavailable reader must return `undefined`. Observations at least 45 seconds old, future timestamps and mismatched workstreams block admission. A registered worker and a reservation with the same stable agent ID consume one slot. An unassigned or failed occupied pane also counts. A missed heartbeat cannot free a durable reservation.

Use the returned authority for every remote operation. Before a new local pane is allocated, call `reserveLocal` with the workstream UUID and a fresh local operation UUID. Only a true result grants a new slot. A replay cannot authorize another start. A capacity reservation alone grants no task permission or checkout ownership. After the local assignment is visible, bind the reservation to its verified agent ID with `bindLocal`. The ledger retains the IDs already counted at reservation until release. An existing agent cannot stand in for a new allocation. Until binding, a visible worker and its pending reservation can temporarily consume two slots. Keep a reservation through any ambiguous failure. Call `releaseLocal` only after confirming the worker stopped or a start had no effect. A bound worker must also disappear from the current open rows and coordinator reservations before release.

Both sides count under the same writer lock. Pending, started and uncertain remote operations count even when the runner is offline. Claims and starts recheck the total without counting their own reservation twice. Run `npm test -- test/hub-local-capacity.test.ts test/hub-dispatch-capacity.test.ts` on the laptop for the two-connection rehearsal.

## Local approval storage

Use `createApprovedDispatchPool` only in an isolated ownership ledger. The trusted hub operator supplies the coordinator identity, generation and provider eligibility from a current local observation, plus the shared inventory described above. Registering the operator does not approve a job. A trusted caller must separately obtain the user's decision on the exact grant and supply its SHA-256 digest, source and original approval time to `approve`. Never accept a self-declared decision from a runner, chat, report or request body.

The ledger retains the task UUID, digest, approval time and any withdrawal time. The approval lasts five minutes on the trusted hub clock. Replaying the same decision cannot extend it. Use a fresh task ID and seek a new approval after expiration or withdrawal. Reserve, claim and begin each require the approval, a seat observation less than 45 seconds old, permission for the provider, the correct owner generation and available capacity. A hub task also needs its matching accepted emergency transfer.

`withdraw` requires the exact task UUID and digest. It cancels an unclaimed reservation and removes its brief. A runner that has claimed the task cannot pass the next begin check. A task already authorized to start may still run. Withdrawal never establishes that a worker stopped and never frees an uncertain slot. Reconcile it with the operator before releasing the checkout.

No daemon opens this adapter by default. Run `npm test -- test/hub-approved-pool.test.ts` on the laptop to exercise disposable grants, restart, withdrawal and an emergency transfer. A live rollout still needs a trusted user decision channel, enrollment, enabling the shared runtime for every participating coordinator, reliable local inventory and reconciliation, verification on the private network and an authorized local executor.

## Local runtime rehearsal

On the laptop, run `npm test -- test/shared-dispatch-runtime.test.ts`. Pass a separate disposable ownership `ledger` and trusted `current` observation callback as `sharedDispatch` to the sole local dispatch runtime. Use its `sharedPool.authority` for remote grants. The runtime reads its own coordinator reservations and registry. Leave the option unset on deployed services. This adapter assumes one trusted coordinator and cannot account for manual launches or other processes that bypass it.

New panes require a committed hold before allocation. An idle replacement reserves its existing slot before exit and keeps it while the pane is empty. Sending a follow-up to the same session does not allocate a slot. At capacity, reviews defer to the review queue. Ordinary requests wait in the local queue and can be canceled before recovery. A healthy refresh retries capacity waits.

After prompt delivery, `confirmLocal` hands accounting to the new registry row only if the fresh observation verifies the new worker and the old assignment is gone. Lost start or prompt receipts leave a durable hold. Never retry the launch automatically. Inspect unreleased rows in `dispatch_local_slots` and reconcile the exact pane and assignment. For a replacement the stored agent identifies the predecessor. Its exit alone cannot establish that the successor stopped. Confirm delivery and the exact new worker before calling `confirmLocal`, or verify that no worker remains before releasing the hold.

Overlapping holds cannot claim the same worker. A later restore may use the same stable ID after the worker stops. If a restore check fails on a newly allocated shell before launch, the runtime releases the unused hold. A failed exit requires separate operator confirmation. Only after verifying that no replacement started and a fresh observation still shows the predecessor may the operator use `confirmed-no-effect` for that replacement. This does not release a newly bound worker. A capacity wait passes to the next queued item when its predecessor is canceled.

## Dispatch on a mounted workstream

Use only disposable profiles and a simulated runner. A paired graph can opt in by calling `connectDispatch` on the result of `openWorkstreams`. Normal startup leaves it disconnected. This attaches only the exchange method to the existing device endpoint. Closing the graph disconnects it. No phone, reporter or coordinator route can enroll a runner or approve a launch.

Specify one runner and workstream per mount. The CPU role currently requires the exact machine name `cpu`. The `hub` role requires an accepted emergency transfer. Pin the instance, agent, pane in `actor`, session and generation returned by the local coordinator operator. Supply a trusted synchronous observer with the complete local Herdr list, its original registry reconciliation time in milliseconds and the allowed providers. Return `undefined` on a failed reader. A partial registry match or a timestamp at least 45 seconds old blocks new starts. Do not refresh a cached timestamp.

Use the returned operator to enroll, approve an exact digest and timestamp from the user, and reserve. Keep its dedicated device credential private. Reservation, claim and start each recheck the verified coordinator, provider policy, approval, ownership and capacity. Only an approved open or active child idea with no pending decision, linked agent, active chat or second registered checkout is eligible. The ledger prevents a second registration for that idea while a worker holds it. All other local Herdr panes count conservatively toward the six slots, even when a remote receipt might already describe the same pane. An open local worker record blocks admission until reconciled. Never run a separate dispatch runtime against this profile.

After a lost reply, use the same runner identity, journal and task ID. Check status before withdrawing or resolving a hold. An uncertain start requires independent confirmation of a stop. The operator cannot stop a process. A dropped connection cannot establish that it stopped. Existing holds and the registration guard persist after unmounting. The adapter assumes a trusted operator and observer. No daemon, user decision UI, real runner, launch or credential provisioning is enabled on either Mac.

Run `npm test -- test/hub-coordinator-seat.test.ts` on the laptop under a disposable home with Node 24 and SQLite serialization support. The fixture tests both roles with simulated sessions. It also loses a receipt after the first simulated start and checks that a restart only reports the existing result.
