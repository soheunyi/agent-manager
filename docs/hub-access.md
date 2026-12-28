# Scoped hub control

These changes are opt-in. Prepare the [read-only hub](hub-base.md) first.
Use only after the operator approves deployment. Keep port 7777 private to
the desktop Mac. Never expose these services with Funnel.

For optional device requests that need a phone decision, see
[named actions](hub-actions.md).

## Access boundaries

The desktop control token is valid only on the desktop listener. Phone
credentials come from the existing Phone access page. Each phone needs a
separate explicit grant for each machine. A grant permits viewing its
reported status and sending, interrupting or approving a turn on that
machine. Do not grant this to a read-only device. A machine token may
report only that machine's state and collect its own commands. It cannot
see the phone page, change grants or select commands for other machines.
It can list the chats of another machine only after a separate share. See
[Connect a chat of the Hub Mac on the laptop](#connect-a-chat-of-the-hub-mac-on-the-laptop).

For a fresh installation add `--control` to both the preflight and the
approved install command. This also checks that 7779 is free and owned by
the launched process after startup. Read-only remains the default.
For an existing hub set `AM_HUB_CONTROL=1` in the LaunchAgent EnvironmentVariables
before the next approved start. Keep the existing hub identity settings.
The additional loopback listener on 7779 must have a dedicated private
Tailscale Serve HTTPS port 8443 on the same DNS host. Verify the port is
unused and the machine has no public routes before setting it up.

```sh
tailscale serve --bg --https=8443 http://127.0.0.1:7779
tailscale serve status
```

Both endpoints require the configured login identity and exact host.
Bookmark `https://<hub-dns>:8443/phone/control/` as **Laptop Control**.
A browser without a valid session sees the sign-in form there. On iPhone,
save an entry in Passwords with that website, the username `Agent Manager`
and the phone credential as its password. The visible username is a label
for AutoFill and is never sent to the hub. If the machine grant is revoked,
the bookmark lets you sign in with another credential. Your read-only session
remains valid until it expires or the credential is revoked.
Tap the credential field, choose the saved entry and tap **Sign in**.
The credential is shown only at issuance. Never put it in a bookmark or URL.

The form sends an explicit same-origin GET to `/phone/control/` with a
bearer and `X-AM-Phone-Sign-In: 1`. A machine grant is required before
the hub sets the 24-hour HttpOnly, Secure, SameSite=Strict cookie. A cookie
alone cannot extend the session. The original sign-in on port 443 still
works. The cookie is host-only and scoped to /phone, and cookies are shared
across ports on a host. Reserve this host for trusted services. The existing
read-only listener does not accept commands. Phone commands also require
the exact HTTPS origin, a custom request header and a JSON body.

## Enroll and revoke

Use the local hub account. Replace the placeholders below. The credential
ID is the phone's UUID, never the phone token. Use the ID from the local
Phone access credentials list. The new device file contains one random
secret and is created exclusively with mode 0600. Transfer it once over
an authenticated private channel, keep it on that machine outside the
checkout and remove the temporary hub copy. No device token goes into a
URL, the LaunchAgent or Git.

```sh
node scripts/hub-access.ts enroll laptop /private/path/new-device-file
node scripts/hub-access.ts grant laptop PHONE_UUID
```

On the laptop use the release with runtime dependencies installed and
the existing local herdr server. The reporter runs in the foreground.

```sh
node scripts/hub-node.ts HOST.tail.ts.net laptop /private/path/device-file
```

The hub stores only token digests, grants, last reports and action audit
data in the private hub/devices.db file under the manager configuration
directory. Command text is cleared on claim or expiry processing. Only
the hub clock determines freshness. Refresh the control page for receipts.
The reporter polls every five seconds, backs off during outages and sends
the latest state on reconnect. A missing report for 45 seconds marks the
machine offline. A machine going offline does not mark agents stopped.
Live controls expire after 30 seconds. One instruction per known Codex
or Claude desktop session can wait up to 24 hours at the hub, including
when the machine is offline. On reconnect a changed session revision
invalidates the instruction. A missing app report leaves it waiting.
Stop, Open and Approve cannot be queued for an offline device. The hub never replays claimed commands.
An uncertain outcome requires checking the pane before another attempt.

Only panes with a stable session and state sequence are controllable. A
send requires an idle, readable composer without a draft. Stop turn sends
one interrupt. To enable the optional approval button on a trusted machine,
pass `--share-approval-prompts` to the reporter. This sends the text of a
recognized Codex one-time command request to the hub and authorized phones.
Leave it off for sensitive sessions. Text filtering cannot guarantee secret
removal. Only a user-confirmed click on an unchanged, focused one-time
choice sends Enter. Other prompts require the native interface. The
reporter rechecks session, revision and prompt before acting. Terminal
changes between that check and input cannot be excluded by the herdr API.

Remove control for one phone or invalidate the device and all its grants
from the hub with the following commands.

```sh
node scripts/hub-access.ts revoke laptop PHONE_UUID
node scripts/hub-access.ts remove laptop
```

Revoking the underlying phone credential also denies subsequent requests
and prevents delivery of unclaimed commands. Already claimed commands can
still run. To disable control, stop the reporters, remove the dedicated
Serve mapping with `tailscale serve --https=8443 off`, remove the control
flag and use the approved hub service restart procedure.

## Connect a chat of the Hub Mac on the laptop

The laptop's Agent Map can connect an existing chat of the Hub Mac to an
Idea. The connection is a record on the laptop. It sends nothing, starts
nothing and gives the chat no worker, approval, Main or folder rights.

Before you start, update both machines to a release with this feature. Run
the reporter of the Hub Mac with `--desktop`, or it reports no desktop chats.

1. On the Hub Mac, let the laptop list the chats of the Hub Mac. The names
   are the enrolled machine names, first the shared machine, then the viewer.

   ```sh
   node scripts/hub-access.ts share hub laptop
   ```

2. On the laptop, name the hub and the laptop's own device file. The script
   saves the path of that file and never its content. No restart is needed.

   ```sh
   node scripts/hub-chats.ts use HOST.tail.ts.net laptop /private/path/device-file
   node scripts/hub-chats.ts status
   ```

3. Open an Idea on the laptop, select **Hub Mac** under the chat list, and
   connect a chat. **Disconnect** removes the connection only.

A share gives the laptop the titles, times, app names and session IDs of
the chats that machine reports. It also says whether a chat is a Main, a
worker or the chat of another Idea. It gives no conversation text. The hub
reads titles from its own apps at the time of the request, and stores none.
They go only with the reports of the hub itself: the machine enrolled as
`hub`, or the one pinned with `AM_HUB_LOCAL_ENROLLMENT`. The chats of any
other machine show without a title, and without the note that a chat is a
Main or a worker. The laptop stores the title
of a connected chat.

The laptop stores the hub name, machine, enrollment, app and session ID.
It compares all of them, and never a title. One chat connects to one Idea,
and one Idea has one chat. The list shows a chat that another Idea uses, on
the laptop or on that machine, without a **Connect** button. The same goes
for a Main or a worker. The line below the title gives the reason.

| The Idea says | Meaning |
|---|---|
| connected | The machine reports this chat. |
| not reported | The machine reports, but this chat is not among its chats. |
| in other use | The chat became a Main, a worker or the chat of another Idea. |
| choose it again | The machine was enrolled again. Choose the chat again. |
| offline | The machine has not reported for 45 seconds. |
| no access | The hub no longer shares that machine with the laptop. |
| hub not reached | The laptop has had no answer from the hub for a minute. |
| not set up | The laptop has no hub settings, or they name another hub. |

The connection stays in every one of these states. It returns to connected
by itself, except after a new enrollment.

Limits:

- The page cannot show the conversation or send to it. Use the chat on the
  Hub Mac. The chat cannot ask the laptop for workers.
- Codex and Claude chats stay visible while connected. An Antigravity chat
  shows only if it was used in the last day.
- Both machines must run. The laptop asks every 15 seconds while a chat is
  connected, and otherwise only when the list opens.

To stop, run `node scripts/hub-access.ts unshare hub laptop` on the Hub Mac
or `node scripts/hub-chats.ts off` on the laptop. To remove or enroll either
machine again also ends the share. An older release ignores the new records.

## Messages to a relayed idea

After the local operator binds a chat in [the relay workflow](hub-plan.md#54-idea-threads-in-a-relay), the control page shows **Message idea** under the machine that owns that chat. Use this control for an idea-addressed message. The regular chat card addresses that particular chat directly, including after another chat takes over the idea.

The hub saves the destination machine and chat when it accepts the message. A later handoff leaves queued messages with their original recipient. Each phone credential can have up to 32 idea messages waiting across machines. Retrying the same message ID uses the existing entry. The hub expires waiting idea messages after seven days and clears their text during delivery checks or periodic cleanup. Direct chat messages retain their 24-hour limit. Removing the machine grant revokes waiting messages. Once the device buffers a message locally, the local hook’s existing 24-hour pickup window applies.

Run the desktop reporter on each participating machine, including the hub when it hosts the receiving chat. Install the matching inbox hook from a full checkout on each machine using the procedure below.

### Device changes after a Codex handoff

When a Codex handoff includes a checkpoint, the operator records the accepting device enrollment with the active chat. A replacement device can report the same machine name and session ID. That does not let it inherit the idea. The phone page hides the stale idea and the hub refuses new phone and peer messages to it, including wakes. The same protection applies if an older checkpoint has no enrollment record. Keep the sender paused, inspect current ownership, and verify the intended device and chat before arranging a fresh transfer. Never backfill evidence from the current machine name.

Going offline with the same enrollment still permits queued mail. Previously addressed messages keep their original recipients and revocation rules. Direct controls for a granted chat, initial bindings and transfers without a checkpoint retain their existing behavior.

### Peer messages to a relayed chat

Peer relay runs only with the separate hub control listener. A read-only hub keeps local routing even if an ownership file exists. Before enabling control on this release, confirm approval for the additive registry table `relay_peer_delivery` and its queue index. They keep routing and enrollment state in the same transaction as the peer exchange. Existing agent identities and registry rows are unchanged by setup.

Before pausing a task that needs peer mail, check the target idea against the hub service’s registry. Use the source workstream UUID even if a similarly named project exists on the hub. Run the first command during preview and the second with the pending transfer immediately before acceptance. Append `--phone "$phone_id"` to each if phone control is also needed.

```sh
node scripts/check-relay-chat.ts "$idea_id" "$source" "$destination" --peer-workstream "$workstream_id"
node scripts/check-relay-chat.ts "$idea_id" "$source" "$destination" "$worktree_id" "$transfer_id" "$receiving_chat" --peer-workstream "$workstream_id"
```

Require exit 0 and `peerRequested: true`. The read-only check verifies that the idea exists, is past initial approval and belongs to the specified workstream. It also checks for the peer delivery table and its expected columns. Exit 1 lists blockers. Exit 2 means the arguments or records could not be verified. The check leaves missing records untouched. Verify sender permissions, active relay service, reporter flags and hook pickup separately. Without this option, the chat check makes no claim about peer mail.

Use the hub’s normal peer-send operation to address an idea in its workstream. On participating receivers, add `--peer-mail` to the desktop reporter command and install the matching Codex or Claude hook from the full checkout. The reporter polls a separate device endpoint using its own enrollment. The hub pins each exchange to the receiving chat and the enrollment that existed when the message was accepted. An older reporter continues to handle its ordinary phone commands. On a new poll or the next minute’s maintenance pass, a revoked or replaced enrollment marks queued mail as failed and previously offered mail as uncertain. Inspect the original chat before resending an uncertain message. A replacement device never receives the earlier enrollment’s queue.

A peer-enabled reporter adds `X-AM-Peer-Status: 1` to the normal device poll. The hub can return `peerIdle: true` when no eligible exchanges are waiting for that enrollment. Only that response can skip the separate mail request for this pass, and only if there are no local receipts to acknowledge. A missing or uncertain hint keeps the separate request. An exchange arriving after the check becomes eligible on the next poll. Older hubs and reporters continue using the existing delivery path.

A passive peer message waits for normal hook pickup. A wake-enabled message can trigger a local notice only after the hub reserves its wake budget or a user releases a held exchange. A held exchange whose chat changed requires inspection. The peer inbox keeps its own private file, separate from phone instructions. An interrupted delivery uses the device’s receipt log to suppress duplicate insertion and wake attempts. A buffered acknowledgment confirms local storage. Actual pickup happens when the receiving chat’s hook runs.

For newly buffered peer mail the matching hook records the exchange ID as
it removes the body from the local inbox. The reporter includes up to 64
pending IDs in the optional `peerPickups` field on its normal authenticated
device poll. The hub records its receipt time in the original message's
`read_at` and returns the IDs it accepted. The hook and reporter must use
the same private inbox. Use the matching full checkout for the hook.

The receipt survives disconnection, reporter restart and a lost response.
It belongs to one hub, machine and enrollment. A later handoff leaves the
old receipt with its original chat. The reporter retains IDs until confirmed.
Older hubs can ignore this field. Older unscoped messages still reach their
hook, but their pickup cannot be reported retroactively. No extra request
is needed to report a pickup.

Pickup means the local hook removed the message. The hook can still exit
before writing its output. Verify the native reply before relying on an
agent to continue work. The receipt does not confirm a wake, mark a person's
activity feed as read, change phone commands or authorize a new writer.

### Sending from a bound idea on the hub

A user link to a desktop chat can survive a transfer as history. For a new
peer send or a held wake release, the hub checks the active chat under the
same lock as the exchange. While a transfer is pending neither side can
initiate a peer exchange as that idea. Replays of committed requests cannot
create new mail. If hub control was requested but could not start, new peer
writes stop until the control store is available.

The hub's desktop registry observes local sessions. To enable sending **from**
a relay-bound idea, the operator must identify the reporter on the hub itself.
On the hub use its own existing reporter arguments with the following flag.

```sh
node scripts/hub-node.ts "$hub_dns" "$local_machine" "$local_token_file" --enrollment-id
```

This prints a fingerprint of the enrollment and exits without connecting.
Independently verify the file belongs to the reporter running on this Mac.
Set `AM_HUB_LOCAL_ENROLLMENT` to that fingerprint in the hub service environment
during an approved restart. Never use a remote machine's file or the credential
itself. Missing or mismatched pins block bound senders. Other local ideas and
delivery to bound ideas do not require this setting.

The sender needs a unique user link, current ownership and a matching desktop
report less than 45 seconds old. A Codex checkpoint also requires confirmation
and a subsequent report. A transfer does not grant workstream membership to
the receiving chat. A remote machine cannot initiate a send through this local
registry. The existing desktop bearer is shared, so these workflow checks
do not authenticate individual callers.

### Sending from a confirmed handoff on a mounted hub

On a separately activated and mounted workstream profile, the loopback desktop
`POST /api/act/peer-send` route accepts the current home Codex relay thread as
`codex-thread:<id>` or `codex-app:<id>`. Use the existing local desktop bearer.
This grants no phone or device API access. The original laptop thread must be
the sole user link for the source idea and match the initial binding. The hub
verifies the local top-level Codex thread, ownership, acknowledgment, pinned
enrollment and fresh report before writing or returning a retry. Each new
exchange records the receiving thread identity and transfer. The original
membership remains in place.

Send only to a related idea with an explicit desktop binding. Use a unique
`idempotencyKey` for each message and reuse it on retries. Passive delivery
is the default. A seventh automatic wake is held. Keep the laptop source
sealed and use disposable profiles for now.

### Review a held wake on the hub desktop

On a mounted hub, open **Workstreams → Hub messages → Review messages**.
Choose the workstream and held message. Inspect its text, destination Mac
and chat ID. **Mark read** only changes your viewing position. It leaves
the recipient inbox and wake budget alone. The activity page shows recent
exchanges plus the selected hold if it is older.

**Send once** asks for confirmation, then queues that one message and
requests a wake. A successful response means queued. Verify pickup and the
actual reply separately. If a request times out, refresh the activity view
and check for **Released** before retrying. Another held message needs
its own approval. A hold from before pairing has no verified machine
route and cannot be continued here.

The local desktop API requires a specific held row in the path, the
matching chain ID and its latest paused revision. It rechecks both
bindings, the sender, the relationship and the receiving enrollment in
the writer transaction. A changed route needs reconciliation. Never
transfer an approval to a replacement session. The desktop bearer is shared
by local callers and cannot prove human identity. Keep it private. Neither
the device API nor the phone interface grants approval access.

### Returning a task to a laptop with peer mail

The hub retains the only active workstream registry. Keep the original
source sealed. A normal Git handback does not reverse a registry migration.

On a **disposable mounted profile** the operator can opt into
`POST /device/relay-peer/v1` by setting `AM_HUB_RETURN_ENROLLMENT` to the
fingerprint printed by the laptop reporter’s `--enrollment-id` command.
Keep `AM_HUB_LOCAL_ENROLLMENT` pinned to the home reporter separately.
Omit the return setting to disable the route. Use only trusted Tailscale HTTPS
on port 8443. Never expose either credential or send a browser cookie.

The grant is machine-wide. A holder of this laptop bearer who knows the
binding identifiers can act for an eligible returning chat. The hub requires
the original user link, accepted home and return checkpoints, the current
laptop binding and a fresh post-confirmation report. The client also checks
local selection and the native Codex identity. Before accepting the return,
use a new top-level Desktop `agent_created_thread` selected with
`hub-node.ts --include-relay` for this enrollment. The laptop CLI rejects
a regular user-created chat even when the reporter lists it. The server cannot authenticate
a particular process on the laptop. Revoke the grant by removing the pin
during an approved restart.

Follow [the return instructions](../plugin/skills/relay/references/transfer.md#resume-peer-messages-on-the-laptop).
Each request names `idea`, `thread`, `transfer` and `op`. History is newest
first, ten items per page with an optional `before` cursor. It excludes held
requests, uncollected incoming messages, other worktrees and legacy local
mail. The pickup timestamp records hook collection, not human attention.
Send text is limited to 4,000 characters. The existing edge checks, wake
budget and durable queue apply. A success records the exchange only.
Removing the opt-in or changing ownership must block later requests,
including retries. No local copy of the graph is created.

## Desktop reports and local delivery

Add `--desktop` on the laptop to read recent Codex, Claude and Antigravity
sessions locally. Reports include provider, session ID, status and a revision
digest. Titles, worktree paths, drafts, transcripts and model settings stay
local. Each poll takes up to 256 agents in pane order, filling any remaining
slots with top-level desktop chats active in the past 24 hours. Waiting
Codex or Claude targets take priority within those desktop slots. Repeated
desktop provider and session pairs are omitted because the local target is
ambiguous.

A chat can age out while the laptop is offline. For a missing target with
a valid waiting instruction, the hub may return an optional `lookup` list
in the existing `/device/poll` response. It contains up to 256 desktop
provider/session IDs from that machine, without command text. With
`--desktop` enabled the reporter checks those IDs on the next pass, even
outside the activity window. It discards the list after one pass or 30
seconds. Archived chats remain excluded. The hub checks the grant,
credential, expiry and revision again before releasing the instruction.
The reporter checks the local target again before delivery. If all 256
slots are occupied by panes, the instruction waits until a desktop slot
opens or the original 24-hour deadline passes.

Open uses the laptop's native provider link. The current
Antigravity integration supports Open only.

For Codex and Claude, install the matching inbox hook on the laptop from
a **full checkout** at the commit named in the release's REVISION file.
The hub archive omits the skill installer and hook. Use Node 24.2 or newer
and run the following in a permanent laptop checkout after opening the
desired desktop apps at least once.

```sh
npm ci
npm run skill:install
npm run skill:status
```

The installer also links the Agent Manager skill, configures the Claude
status line if available and installs the Antigravity plugin if present.
Check that UserPromptSubmit is installed for each app and PostToolUse for
Codex. Restart the apps and review any Codex trust prompt. Keep the checkout
in place because the hooks reference its absolute path.

The node first tries direct delivery to a loaded Codex session. If the owner
is unavailable, or for Claude sessions with a known CLI ID, a private local
buffer holds the instruction for the session's prompt hook. A wake carries
no instruction text. The phone distinguishes buffered messages from submitted
commands. The hook can consume messages once, for up to 24 hours. Expiration
is checked on pickup and old entries are purged on the next write. No offline
registry is created. A failure to prepare the local buffer before insertion
reports `failed`. If submission may already have happened, the receipt says
`uncertain`. Check the destination before retrying.

Machine-key rehearsals are deliberately separate from startup. On the laptop
run `node scripts/check-machine-migration.ts laptop` to create synthetic agents
in memory and assign machine-qualified keys. The rehearsal temporarily scopes
the desktop, session and pane indexes by machine. It checks that two machines
can reuse native identifiers, rejects duplicate sessions on the same machine,
then rolls back the fixture and index changes. It verifies the original agent
identities and key assignments before testing and again before removing the
mapping. A mismatch stops the rehearsal. Disk databases and attached databases
are refused. Activating a migrated registry is a separate decision.

The rehearsal resolves desktop and Herdr reports against both machines after
they have identical native IDs. The lookup takes the machine from the trusted
enrollment. It checks the current occupant and its machine key together.
A missing, ambiguous, ended or conflicting identity gives no match. Never
fall back to the newest local pane, even when the pane and session IDs match.
A match establishes identity only. Report freshness and command authorization
still need separate checks. The running server continues to use a single-machine
registry. Do not import foreign rows into it.

## Reconcile machine reports in memory

On the laptop, `node scripts/check-machine-migration.ts laptop` also feeds
two authenticated synthetic polls with identical pane and session IDs into
one disposable registry. It verifies separate agent IDs and reverses the
writes. Run `npm test -- test/hub-report-registry.test.ts` for the offline,
enrollment, pane rotation and failure cases.

The optional local call `HubStore.syncRegistry(db, machine)` reads the
device store's latest committed poll. It is available inside the synchronous
`withMachineRegistry` rehearsal after `migrateMemory`. Use a trusted operator
selection for the first sync. It pins that device's enrollment for the
scope. Revocation, a replacement credential, conflicting reports at the same
receive time or an older receipt prevent further updates. A report at least
45 seconds old still pins the enrollment and receipt, but returns an offline
result without changing any agent rows. The report path accepts Codex,
Claude and Antigravity desktop and Herdr identities only.

A successful sync returns the reported IDs, machine-qualified keys, revisions
and statuses. Use this result for current presence. Registry rows preserve
history. Omitted agents, unknown statuses and a reused pane do not establish
an exit. Only a matching explicit stopped observation ends an agent. The
registry excludes result text and approval prompts. Invalid identities undo
the batch, including its receipt. Legacy local pane operations and the
single-machine reconciliation sweep are unavailable during the scope.

Both stores must be in memory. The rehearsal always rolls back. Server
startup, device polling and real registry files remain unchanged. No report
grants ownership, dispatch rights or permission to move the coordinator.

## Checkpoint a stopped peer hub

Use the local operator command for a hub that already has a registry, peer
delivery queue, device store, relay ownership ledger and writer profile. Use
the matching checkout or release on the hub itself. Stop the hub service and
other writers first. Leave the original service profile, device keys and
writer authority in place. Use the exact service HOME and unset AM_REGISTRY.
Use a private local filesystem with stable paths and trusted ancestors. Keep
other processes from renaming files or directories during these commands.

```sh
umask 077
parent=$(mktemp -d "$HOME/hub-recovery.XXXXXXXX")
node scripts/hub-registry-backup.ts checkpoint-hub "$HOME" "$parent/saved"
# Record the returned sha256 separately in a trusted location.
node scripts/hub-registry-backup.ts verify-hub "$parent/saved" --sha256 SHA256
node scripts/hub-registry-backup.ts recover-hub "$parent/saved" --sha256 SHA256 "$parent/detached"
```

Capture refuses an active or suspended profile. It holds the writer lock
and every participating SQLite write reservation before reading the first snapshot.
SQLite may recover a hot journal or checkpoint the source WAL. Only the
copies switch to rollback journals. Use owner-only directories and files.
Each database must fit within 256 MiB. Each output needs a new directory
outside the profile and input. Treat any failure as incomplete. Leave
partial output alone and retry with a new name.

The manifest binds registry.db, devices.db, relay-owners.db and any
mounted workstreams.db to one receipt. Check the **latest independently retained digest**. A valid old
receipt cannot detect newer writes, handbacks or access revocations.
Keep copies private on the hub. They include sensitive messages, access
hashes, grants, command receipts, paused transfers and chat history.
Reporter credentials, device-local inboxes, external jobs, Git files and
the profile lock remain separate.

Recovery produces a detached copy for inspection. It never installs files,
resumes work, replays commands or changes who may write. Keep the source
paused after a destination has accepted writes. Reconcile subsequent
writes and external actions before considering any separately authorized
cutover. The single-registry backup below still refuses peer-enabled files.

## Offline registry backup and verification

Read-only SQLite snapshot backup and verification run only on separate, private
rollback-journal offline files and never access
`~/.config/agent-manager/registry.db` or `AM_REGISTRY`. Each backup creates one
new private directory (`0700`) exclusively and writes `registry.backup.db`
(`O_EXCL`, `0600`) by copying the standalone image between open file
descriptors and matching its SHA-256 to the source, followed by writing and
fsyncing `manifest.json` (`O_EXCL`,
`0600`) only after full verification succeeds.

Never copy only the main `.db` file (`cp`) of a WAL-mode registry, and never
pass a live or WAL-mode database directly to `backup`: all WAL-mode sources
(active, bare, detached or paired with empty/unusable sidecars) and all
`-wal`/`-shm`/`-journal` sidecars are refused. Always acquire the offline
source through SQLite inside a private directory (`0700`) under a restrictive
umask (`umask 077`) so the intermediate copy is mode `0600` from creation:

```sh
# 1. Acquire an image from an authorized source that SQLite can open
#    read-only, including an active WAL database with usable sidecars.
(umask 077 && mkdir -m 0700 PRIVATE_ACQUIRE_DIR && \
  sqlite3 -readonly SOURCE_WAL.db "VACUUM INTO 'PRIVATE_ACQUIRE_DIR/offline-source.db'")
```

For a **known cleanly shut down** WAL database, some SQLite builds cannot
open it read-only after the sidecars disappear. Only when authorized to open
that private, offline original for writing, use the alternative below instead
of step 1. SQLite may create sidecars beside the original. Use a fresh
acquisition directory. If the source must stay read-only or its history is
uncertain, stop and request a consistent export from the owner. Never use
a detached main file copied from a running database.

```sh
(umask 077 && mkdir -m 0700 PRIVATE_ACQUIRE_DIR && \
  sqlite3 'file:SOURCE_WAL.db?mode=rw' "VACUUM INTO 'PRIVATE_ACQUIRE_DIR/offline-source.db'")
```

Continue with the self-contained rollback-journal image from one of those steps.

```sh
# 2. Back up the private offline copy to a NEW private directory and record the printed sha256
node scripts/hub-registry-backup.ts backup PRIVATE_ACQUIRE_DIR/offline-source.db NEW_BACKUP_DIR

# 3. Verify the backup read-only against the separately recorded sha256
node scripts/hub-registry-backup.ts verify NEW_BACKUP_DIR --sha256 SHA256
```

`backup` never modifies or deletes the intermediate offline copy; keep
`PRIVATE_ACQUIRE_DIR` private (`0700`) and remove the intermediate copy only
after verification succeeds if you do not need to retain it.

The router's optional `router_sends` table must contain its draft primary key
and delivery fields. Legacy copies without the later `status` column are accepted.
The command syncs the directory and its parent and verifies the finished backup
against the source digest before issuing a receipt. If the filesystem cannot
sync directories, the command fails without a receipt.

Safety boundaries:

- **No overwrite or destructive cleanup (explicit completion protocol):**
  Existing directories and files are refused; no files or directories are
  renamed, unlinked, hard-linked or recursively deleted. A backup is complete
  only when `backup` exits successfully and returns a receipt with `sha256`
  (recorded separately by the operator). Failures before the final manifest
  write/sync phase retain incomplete output in the new directory without
  `manifest.json`. Because failed outputs are never unlinked or renamed, an
  I/O, sync or final directory-check failure during manifest writing/syncing
  may leave a partial or unsynced `manifest.json` on disk without a success
  receipt; treat any failed backup command as incomplete and never accept a
  directory solely because `manifest.json` exists without a returned receipt
  and `verify --sha256`.
- **Private, pinned input and live-path guards:** Source and backup files must
  reside in a user-owned private directory (`0700`/`0500`, no group/other
  permissions) with private file permissions (`0600`/`0400`, no group/other
  permissions). Inputs are resolved once with `realpathSync.native`, pinned
  with `O_NOFOLLOW` file and parent-directory descriptors, and re-verified for stable inode, parent
  directory, permissions, absence of sidecars and content hash through capture
  and verification. Paths and inodes are checked against
  `~/.config/agent-manager/registry.db`, the exact `AM_REGISTRY` path
  (including trailing whitespace), case-variant aliases, hard links
  (`nlink > 1`), symlinks and `-wal`/`-shm`/`-journal` sidecar names.
- **Fail-closed journal and integrity checks:** Only clean rollback-journal
  single-file databases (SQLite header format 1 with zero `-wal`, `-shm` or
  `-journal` sidecars) are accepted; all WAL-mode sources and all sidecar files
  are refused before opening SQLite. Only single-machine registries are
  supported; persistent or machine-scoped registries (including case-variant
  `agents.machine` columns, `hub_*` tables and `relay_peer_delivery`) are refused. Verification checks
  the caller-supplied SHA-256, `PRAGMA integrity_check`,
  `PRAGMA foreign_key_check`, required durable `Registry` tables and columns
  (including primary keys, rowid `INTEGER PRIMARY KEY` semantics on
  generated-ID tables, unique constraints with `BINARY` ascending keys, and
  foreign keys), non-empty `agents`/`workstreams` IDs, and exact definitions,
  predicates, `BINARY` key collations and ascending sort order (via
  `PRAGMA index_xinfo`) for five validated indexes: `agents_external`,
  `agents_product_session`, `agents_pane`, `peer_exchanges_idempotency` and
  `notification_deliveries_active_key`. Other non-unique indexes, general
  column types/nullability and application-level business-rule relationships
  are not checked; passing verification confirms structural backup integrity
  only and does not establish operational readiness.

## Restore a verified offline copy

Use the digest saved separately when the backup succeeded. Choose a new
directory outside the backup with an existing parent. Run this from the
Agent Manager project with the normal live-registry path settings.

```sh
node scripts/hub-registry-backup.ts restore BACKUP_DIR NEW_COPY_DIR --sha256 SHA256
```

The command verifies the package before extraction and again after the copy
is synced. It writes only `NEW_COPY_DIR/registry.restored.db`. A successful
receipt gives its absolute path, byte size, SHA-256 and logical state digest.
The file matches the verified single-machine image byte for byte.

Existing destinations are refused. On failure, treat any partial output as
unusable and choose a new directory for the next attempt. The command leaves
the backup and any existing registry in place. It does not switch services,
migrate identities, or authorize a live rollback. A live recovery must account
for later revocations, undelivered mail and current worktree ownership.

## Rehearse a peer route in a new registry

To reproduce a missing idea on an isolated hub, run this on the laptop
against a verified offline backup containing synthetic data. Use a Node
build with SQLite serialization support. Keep the backup on the laptop.

```sh
node scripts/hub-registry-backup.ts peer-copy BACKUP_DIR NEW_COPY_DIR --sha256 SHA256 WORKSTREAM_UUID IDEA_UUID
```

The receipt identifies a new private `registry.peer.db`. Only the workstream
UUID and selected idea's canonical path are included. The ideas retain their
UUIDs, parent relationships and open or active statuses. Labels are UUIDs.
Any pending change on the path, missing or conflicting parent, or prior
peer exchange, wake chain or edge cursor in this workstream stops preparation.
This avoids resetting an existing wake limit or losing a previous receipt.

Only transfer the new image through the private route. Check its SHA-256
against the receipt **before** opening it in a disposable home with
`AM_REGISTRY` pointing to the new file. Use independent test enrollments,
ownership ledger and inbox. Enable peer storage through the control service
and run the `check-relay-chat.ts --peer-workstream` check above with the original workstream and idea IDs.
An empty registry of senders has no authority. Explicitly link a synthetic
sender to the direct parent or root, and verify the exact receiving chat
before testing delivery. No Main, coordinator, agents, collaboration grants,
mail, private names or findings are copied.

This is a routing rehearsal. Never substitute this file for a running
registry or enable a second writer for a live workstream.

## Share a result with the phone

Start the reporter with `--share-results` only on a machine from which
you want to publish results. On that machine, use
`node scripts/hub-result.ts PROVIDER SESSION publish` and enter the
approved summary on standard input. Use `clear` in place of `publish`
to withdraw it. Match the local session ID and provider exactly, for example
`codex` in herdr or `codex-app` on the desktop. The reporter includes the
summary only when exactly one current agent matches. No transcript, log
file or terminal screen is read for this feature.

Use at most 2,000 UTF-8 bytes and omit secrets, personal data and paths.
A few common credential formats are rejected, but review the text yourself.
All phones with control rights for that machine can read the result. Local
publication expires after 24 hours. Clearing or expiry reaches the hub
on the next successful report. An offline machine can still show the last
received result, with its last report time, until then.

The local reporter stores delivery receipts in the private node directory.
Each receipt belongs to a specific host, machine and token. The node records
an uncertain result before acting, so restarting after a lost connection
cannot replay the request. It retries acknowledgment on reconnect, without
keeping a local copy of the command text. The control view uses stable
machine-qualified session keys even when panes move.

The grant command checks that the credential is active in the local
registry, opened read-only. The local mail directory must be private to
the user (0700) and mail.db uses 0600. Hook pickup is at most once. If
the hook exits between deleting the mail and writing its response, the
instruction can be lost. Check the destination before retrying.

The node caps reports at 1 MiB. When necessary it omits whole optional
summaries and then approval prompts, keeping identities and receipts.
An omitted prompt has no approval button. A stale report or database
read failure does not clear a previously notified attention episode.
Disabling hub control retires machine alerts silently at the next refresh
with notifications enabled. After re-enabling control, fresh reports can
alert again. Local unread and job alerts are independent of this setting.

## Durable offline machine registry

Run this only on **disposable data**. Use a Node build with both
`DatabaseSync.serialize` and `deserialize` (tested on v24.23.0).
The commands fail before opening inputs if either method is absent.

```sh
node scripts/hub-machine-registry.ts prepare BACKUP_DIR --sha256 BACKUP_SHA256 laptop NEW_DIRECTORY
node scripts/hub-machine-registry.ts inspect IMAGE --sha256 GENERATION_SHA256
```

Supply the original machine of the verified single-machine backup. A successful
prepare returns a new private compressed image and its SHA-256. Keep the receipt
outside the directory. Use only trusted receipts from successful commands,
never a digest calculated from an untrusted file. The archive contains private
registry data. Compression prevents accidental use by the legacy SQLite opener
and provides no encryption. The compressed and raw limits are each 256 MiB.
Use a fresh sibling directory per generation. A failed operation can leave
incomplete output. Do not use it.

The local TypeScript API in `server/offlineMachineRegistry.ts` takes the last
receipt as input. `syncGeneration(receipt, newDirectory, devices, machine)`
reads one committed poll from an already-open HubStore, including a disk-backed
fixture. It returns the next receipt and the report result. The operation runs
on a separate memory database and commits before serialization. No device token,
grant or command is imported. The previous image remains unchanged. The parent
digest identifies the input, and the backup digest identifies generation zero's
source. Persist the latest successful receipt separately. This is a manual
offline workflow with no shared head or concurrency arbitration. Starting twice
from the same input creates two branches. Do not treat either as a live writer.

The existing 45-second freshness and identity checks apply per machine. A
provisional pane alone cannot prove a session survived a restart. If a report
would displace such a row, sync refuses the entire batch. Resolve the ambiguity
in the source before preparing another copy. Generation zero rejects duplicate
live Herdr panes and missing, duplicate, Main, thread or active worker coordinator
assignments. Unassigned workstreams remain unassigned. Reports never elect a
coordinator. This check covers stored assignments only.

Reopen a prior generation with its own receipt to inspect history. Restore
the original backup into a new directory with the restore command above for
a single-machine copy. Later observations remain in later generations. There
is no in-place downgrade, service startup change or live migration.

## Suspend the source before a registry cutover

One local service may run per Agent Manager profile. It reserves
`~/.config/agent-manager/writer/authority.db` before creating a token,
starting the registry or dispatching work. Another port or registry path
in the same profile shares that reservation. On exit the process lock
expires. A committed suspension survives restart and prevents local startup.
Keep the private writer directory with the profile. Never delete its files
to clear a busy, damaged or suspended state.

Rehearse on a **disposable home with synthetic data**. A live transition
requires separate authorization. Use a local filesystem, a private config
directory, a stopped default registry and Node with SQLite serialization.
First stop and reconcile all workers, pending side effects and older
service versions. The lock coordinates upgraded servers only. Preserve
the original and a verified offline backup before proceeding.

The source must be an independent, private, clean DELETE-journal copy in
the disposable profile. Do not use a WAL file or remove any sidecars.
The profile and database must be on one volume. Set `lab` to the absolute
path of this disposable home. Leave `AM_REGISTRY` unset. Use the matching
single-machine backup directory and its separately retained digest.

```sh
HOME="$lab" node scripts/hub-machine-registry.ts hold-source "$backup" --sha256 "$digest" "$lab"
HOME="$lab" node scripts/hub-machine-registry.ts source-status
```

The first command changes the source in the lab. It compares the source
to the verified backup, including row order and text bytes. One SQLite
transaction records a fresh hold ID in both databases and blocks row
inserts, updates and deletes in the source. Keep the receipt. After a
lost response, inspect the hold with `source-status` before retrying.
The status command checks the profile only. A busy or missing profile
is an error. A private rollback journal left by a crash belongs to SQLite.
Leave it in place. If preparation was interrupted and status shows no
hold, retry preparation with the same verified backup. If cancellation
was interrupted and status still shows the original hold, retry cancellation
with that ID. A missing hold after cancellation means you should verify
the original state before restarting. Resolve any unexpected state first.

A hold grants no destination rights. To abandon preparation **before any
activation**, use the exact hold ID and the same verified backup.

```sh
HOME="$lab" node scripts/hub-machine-registry.ts cancel-source "$backup" --sha256 "$digest" "$lab" "$hold_id"
```

Cancellation checks the guards and original state in the same transaction
that removes the hold. It preserves the existing database and its rows.
It cannot roll back work accepted at a destination. Schema edits, file
replacement, other profiles using separate copies and external processes
need separate controls. Do not enable a new writer with these commands.

## Pair a populated laptop and a standalone hub offline

Use two separately verified, unsynced generation-zero images made from
**synthetic offline registries**. The first supplies the only workstream
graph and its coordinator assignments. The second represents the standalone
hub before it has any workstreams. Run on the laptop with the same SQLite
serialization support used for generation zero.

```sh
node scripts/hub-machine-registry.ts pair "$first_image" --sha256 "$first_digest" "$second_image" --sha256 "$second_digest" "$new_directory"
```

Retain the successful output receipt separately. Its `supplement` field
identifies both input digests and the second machine. The new private image
keeps the first machine's IDs and messages. It adds the other machine's
identity columns, parent relationships, status history and ordinary mail.
The second machine's worktree paths, titles and phone credentials stay out.
The result can contain private task records and message bodies. Keep all
images private. Never publish them or use a full real registry as a device
bootstrap file.

The same manager ID, session, pane or message number may occur on both
machines. In the combined image use `hub_origin_agents(machine, original)`
to find `agent_id` and `hub_origin_messages(machine, original)` to find
`message_id`. The secondary IDs are mapped even for a previously unused
number or name. Only the new image has these mappings. Preserve the original
backups for recovery. Pairing does not deliver or acknowledge mail.

The command rejects a phone-bearing primary, duplicate origins, unresolved
message endpoints, unsupported secondary assignments or peer history, and
previously paired or synced images. Reconcile independent workstreams and
pending deliveries separately. A fresh disposable device store needs both
machines enrolled before importing a paired image. Its existing grants and
revocations remain separate. A successful rehearsal does not switch the live
registry, move a coordinator or permit a second writer.

### A standalone hub with peer delivery enabled

The ordinary backup rejects even an empty relay delivery table. For a
**synthetic rehearsal only**, acquire the second input from SQLite into a
new private rollback-journal file as described under offline backup.
Keep the acquisition and its SHA-256 receipt on the machine where you made
it. Use an independently pinned, unsynced generation zero for the first input.
Run on the machine holding the acquisition with SQLite serialization support.

```sh
node scripts/hub-machine-registry.ts pair-hub "$first_image" --sha256 "$first_digest" "$offline_hub_db" --sha256 "$acquisition_digest" "$hub_machine" "$new_directory"
```

The new image records the acquisition digest in `supplement.secondary`.
It adds only agent identities, parent references, timestamps and status history.
Keep the original hub acquisition for recovery. Phone access, revocations,
human read positions and schema metadata remain local to that source. The
result does not back them up. The operation rejects a differing core schema,
unknown tables, assigned roles, ordinary mail, outstanding or historical
deliveries and independent work. Empty legacy board tables are allowed.
Schema checks tolerate SQL formatting differences and the narrower delivery
constraint retained when an empty M5b peer mailbox is upgraded to M5c.
The source stays read-only. Write a fresh output for each attempt and keep
the pins separately. Never use this command to replace a running registry.

## Mount and recover the paired workstream store

This is an opt-in rehearsal for **disposable profiles and synthetic data**.
Do not run it on production or move a real workspace without separate
authorization. The machine directory step alone keeps the complete graph
on the laptop. Mounting a graph requires an additional private transfer.
The full paired archive can contain sensitive message bodies, findings,
project paths and workstream membership. Never send a production archive
for a directory-only setup.

1. Complete the paired directory transfer below. Confirm the exact transfer,
   both independently retained SHA-256 values, the verified source hold and
   the hub's recorded activation. The source stays suspended. Stop the
   destination service. The local hub registry must be standalone, with
   no workstreams or peer exchanges. Reconcile outstanding side effects.
2. With the same released code on both hosts, bring only the authorized
   synthetic paired archive to a private folder on the hub. Use a trusted
   local filesystem and the matching directory projection. Set HOME to
   the disposable profile, unset AM_REGISTRY and run from the full checkout.

```sh
node scripts/hub-machine-registry.ts install-workstreams "$HOME" \
  "$index" --sha256 "$index_sha" "$pair" --sha256 "$pair_sha"
```

3. Keep the original directory settings, private control and hub mode
   enabled. Set `AM_HUB_WORKSTREAMS_SHA256` to the approved **pair**
   digest. The installer never sets this option. The service takes its
   profile reservation, checks the installation against the local writer
   and device stores and opens the existing graph. An absent or incorrect
   pin, changed file identity or incomplete installation blocks startup.
   After an interruption repeat the same installation command. It can
   finish an untouched original or verify an existing installation. It
   never overwrites a working graph or grants a second writer.
4. The device peer queue, pickup acknowledgments and enrollment sweep use
   the paired mailbox. The desktop Hub messages panel reads that same
   mailbox. The local registry retains phone authentication. Local workstream
   creation is disabled. Use **View idea map** for an existing mounted
   workstream. Click a node to rename it or add a child, record a finding,
   change its description or status, or review proposals and collaboration
   links. The root shows the recorded coordinator and whether it is the
   original suspended assignment. Membership and worker dispatch remain separate.
   Do not start a coordinator, dispatch workers or resume the old source
   based on this step.

The desktop fetches one map on demand through
`GET /api/workstreams/:id/hub-map`. It shows the last loaded chat bindings,
plans and up to 50 recent findings per node. Reload for current information.
The desktop token grants map access to all holders, including local tools.
Phone and device credentials grant no access to this route.

Use **New hub workstream** for a root without an assigned Main or coordinator.
This posts a `create` edit to `/api/workstreams/new/hub-map` with the
`hubCatalogRevision` from the snapshot as its revision. An outdated form
requires reviewing the current workstream list before trying again.

A POST to an existing map takes the returned `revision` with a single
`edit` from `shared/hubMap.ts`. The server serializes changes and blocks
edits during a pending workstream handoff. After a lost reply or conflict,
reload and inspect the map before retrying. The browser retains the current
form on a failed save. Changing nodes or reloading discards unsaved input.

The graph records committed edits in order. Operator recovery replays these
edits in the sealed source transaction and checks all graph tables before
releasing the laptop. Keep both machines on the same revision. An old
restore tool will refuse changed workstreams. Preserve the graph and its
journal together, including previously edited descriptions and findings.

Use the stopped hub checkpoint commands above after new writes. A mounted
profile requires version 2 with all four databases, including the graph at
`hub/workstreams/workstreams.db`. The detached output lists that file as
`workstreams.db`. Checkpoint verification checks the recorded activation,
paired origins and historical chat bindings. Three-store version 1 remains
available for unmounted profiles. A partial set or mismatched graph is an
error. Retain the private writer directory on its original host. A detached
copy has no authority to start services, resume a coordinator or reverse a
registry transfer. Returning worktree ownership remains a separate operation.

## Rehearse a single mounted coordinator

Use only the paired **disposable profiles** above. Keep the real coordinator
in place. These commands change the record for an already running Herdr
session. They never stop, start, prompt or dispatch an agent. The laptop
registry stays sealed. The imported laptop coordinator is recovery history.
The opt-in assignment in the mounted graph supersedes that history while
the graph is mounted.

1. Verify that all work for this move has stopped, including previous
   coordinator processes on either host. Reconcile transfers, workers
   and reservations. A timeout, offline laptop or missing report cannot
   establish that a process has stopped. The operator must confirm that
   independently. Do not resume a released session. A positive last
   report, even a stale one, blocks release. Obtain an updated report.
2. Set the same private HOME, Herdr socket and verified hub
   `AM_HUB_LOCAL_ENROLLMENT` as the rehearsal service. Unset AM_REGISTRY.
   Use one idle, interactive Herdr agent in a dedicated pane. Verify its
   provider and native session. Codex also requires its matching thread
   name and local index. Let the enrolled hub reporter report it first.
   Stop the disposable service. From the hub project, inspect the current
   assignment. If occupied, release only the verified stopped predecessor.

```sh
node scripts/hub-coordinator.ts status "$ws"
node scripts/hub-coordinator.ts release "$ws" "$instance" "$generation" --confirmed-stopped "$previous_agent"
```

3. Use the returned generation and instance. With the service still
   stopped and the report less than 45 seconds old, bind the exact pane
   and session. Each transition advances the generation. After a lost
   response use status before retrying. Keep the private receipt.

```sh
node scripts/hub-coordinator.ts bind "$ws" "$instance" "$generation" "$pane" "$session"
```

4. Restart the same disposable service with its original pins. Wait for
   a newer hub report and desktop reconciliation. A request to the local
   desktop route `POST /api/act/hub-coordinator` uses the desktop bearer
   and JSON. Send `instance`, `workstream` (the receipt's `ws`), `agent`,
   `actor` (the receipt's `pane`), `session`, `generation`, and `op`
   set to `list`. For a write use `op` set to `edit`, the returned map
   `revision`, and one `edit` object. Always include `node`, the idea ID
   or root workstream ID.

   - `propose` takes `name` and optional `description`, `why` and `plan`.
   - `finding` takes `text`.
   - `status` takes `status` and optional `why`. Done and dropped require
     desktop review, as do new proposals.
   - `explain` takes `why`, `plan` or both.

   This route cannot grant seats, approve proposals or dispatch workers.
   The existing desktop bearer is shared by trusted local tools. The
   checks verify the named assignment and its running session. They do
   not authenticate the calling OS process as that agent. Phone and
   device tokens grant no access.

5. A local profile pin covers the assignments. A change to just the
   portable database cannot grant authority. Keep both hosts on this
   version. Release all hub coordinators before retiring the profile.
   Restoring the laptop retains the original coordinator assignment and
   replays recorded findings and proposals. No process starts on restore.

## Peer history after pairing

A message imported from a prior registry keeps its original machine and
message number. Messages written through the peer relay on a paired graph
use a separate exchange ID. The same transaction records the sending agent
and its machine key, the recipient chat, the binding that selected it and
the enrollment used for delivery. A held wake has no message number until
release. If the idea moves away and returns to the same pane under a new
binding, the previous held wake cannot use that binding. A wake held
before pairing stays held because it has no verified machine route.
Reconcile the original recipient and any pending work before a new send.

Keep the corresponding ownership history. Reopening the relay checks
the original binding against the historical links. Pickup still refers to
the original destination after a handback. A changed or revoked enrollment
cannot take pending mail. Offline verification refuses missing origins and
conflicts between imported and newly created messages. Never infer an old
route from the current owner.

This applies to the paired mailbox adapter and generation verification.
The ordinary service still refuses to open a paired graph as its local
registry. Installing the machine directory alone grants no mailbox access.
Use disposable profiles for this rehearsal.

## Transfer a paired identity directory with the source suspended

Use **two disposable profiles with synthetic records only**. This is one
step of a registry cutover. It installs the hub's persistent report index
and keeps the original registry suspended. It does not move the workstream
graph, start a coordinator or authorize a live migration. A successful
activation leaves the source suspended until a verified operator rollback.
Use the ordinary report directory rehearsal below if you only want to
test identity lookup.

Use separate trusted local filesystems, private directories, stable paths,
the same code revision, stopped profiles and the existing authenticated
operator channel. Keep other writers stopped. On the laptop, use a Node
build with SQLite serialization. Set HOME to the disposable home on each
machine, unset AM_REGISTRY and set `umask 077`. Use a new private working
directory for the receipts. Protect the JSON files and check every exit
code. Use new filenames on retry. The commands run from a full checkout.

1. Prepare the laptop backup and an unsynced paired generation from that
   backup and the intended standalone hub. Verify the machine names
   `laptop` and `hub`, enrollments, acquisition and separate digests.
   Suspend the laptop source as above. Use that hold ID and exact backup.
   Export only identity keys, latest status, coordinator IDs and provenance.

```sh
node scripts/hub-machine-registry.ts directory-copy "$pair" --sha256 "$pair_sha" "$new_dir"
node scripts/hub-machine-registry.ts offer-source "$HOME" "$backup" --sha256 "$digest" "$hold_id" "$pair" --sha256 "$pair_sha" > "$offer"
```

2. Verify the export digest matches the offer's `seed`. Transfer just
   `machine-directory.json` and the offer privately to the hub. Keep
   the full generation, mail and backup on the laptop. Set `index` to
   the received file, `index_sha` to the verified export digest. On the
   stopped hub, reserve one destination and send its reply to the laptop.

```sh
node scripts/hub-machine-registry.ts reserve-hub "$HOME" "$index" --sha256 "$index_sha" < "$offer" > "$reservation"
```

3. On the laptop, check the reservation came from the intended hub. Seal
   this transfer to its exact challenge. Send only the returned seal to
   the hub. The per-transfer signing material stays in the source writer
   database. Only the committed decision releases a signature.

```sh
node scripts/hub-machine-registry.ts seal-source "$HOME" "$backup" --sha256 "$digest" "$hold_id" < "$reservation" > "$seal"
```

4. On the hub choose **one** outcome. To install the identity directory,
   run the following and retain the result. Reopen with the two directory
   settings below using the index path and its digest. Wait for fresh
   authenticated reports. Only the retirement procedure below can restore an activated source.

```sh
node scripts/hub-machine-registry.ts activate-hub "$HOME" "$index" --sha256 "$index_sha" < "$seal"
```

To abandon the reservation before activation, run this on the hub and
return the rejection to the source.

```sh
node scripts/hub-machine-registry.ts reject-hub "$HOME" < "$reservation" > "$rejection"
```

To resume after rejection, run this on the sealed laptop.

```sh
node scripts/hub-machine-registry.ts release-source "$HOME" "$backup" --sha256 "$digest" "$hold_id" < "$rejection"
```

Before sealing, cancel the original hold with `cancel-source` and reject
any outstanding reservation. After an interrupted operation inspect
`source-status`. A held source can be offered or sealed. Retry the same
step with identical inputs. After a lost release reply confirm there is
no hold and recheck the source before restarting. A lost connection,
receipt or timeout never releases a seal.

The hub commits the decision in both the devices database and the private
`writer/decisions.db` ledger using SQLite rollback journals on one volume.
Keep both writer directories intact, including the source authority.
Never copy or roll back the authority files or use a detached checkpoint
as permission to run. Stop for reconciliation on missing or mismatched
records. A rejected reservation cannot later accept a delayed seal.

## Roll back a mounted registry on disposable profiles

Ordinary task handback keeps the hub registry running. This separate operator
procedure **permanently retires the disposable hub profile**, including its
device and ownership stores. Use only on an isolated pair created with this
version on both hosts. Earlier reservations support rejection before
activation only. Never roll back an authority file or start a backup.

1. Return every worktree to the laptop. Stop all participating agents,
   reporters and services. Resolve pending transfers, remote dispatch,
   active commands, approvals and in-flight deliveries. Keep both profiles
   offline. Use the same trusted private directories, synthetic HOME,
   authenticated transport and umask as above.
2. Run on the hub with the exact original hold ID. Provide a **new**
   directory under a private parent. Keep the full four-file checkpoint
   and manifest on this machine. The operation verifies that checkpoint,
   fences the active stores and commits the proof before returning it.

```sh
node scripts/hub-machine-registry.ts retire-hub "$HOME" "$new_dir" "$hold_id"
node scripts/hub-machine-registry.ts retirement-receipt "$HOME" "$hold_id" > "$proof"
```

If the response was lost, use the second command alone to recover the
committed proof. A checkpoint without a proof conveys no authority.
After a failure confirm the original hub is still active or retired before
retrying. Keep the laptop suspended on any uncertainty.

3. Send only the proof and the checkpoint's `workstreams.db` to a new
   private directory on the laptop. The graph contains private messages
   and workstream data. Keep the hub ledger and all other stores on the hub.
   Use Node with SQLite serialization on the laptop.

```sh
node scripts/hub-machine-registry.ts restore-source "$HOME" "$backup" --sha256 "$digest" "$hold_id" "$received_graph" < "$proof"
node scripts/hub-machine-registry.ts source-status
```

4. Confirm the hold cleared and check the counts and Edge Activity before
   resuming local work. If the reply was lost, check status and history
   first. The original laptop links and coordinator remain in place.
   Review the correct local chat before resuming each idea. Relay history,
   human cursors and wake budgets survive. The original pickup times,
   message numbers, bindings and final delivery states are in
   `retired_peer_routes`. Queued and held messages remain historical.
   Reconcile those manually. A retired route cannot deliver or wake again.
   Unrelated graph edits require reconciliation before the laptop can open.
   This procedure neither launches agents nor provisions a replacement hub.

## Opt-in report directory for a disposable hub

The directory lets the hub resolve an authenticated observation to the same
manager ID after a restart. It also gives relay preview and final acceptance a
second check on the receiving chat. The existing service has this option off.
Use a fresh, disposable hub home with synthetic enrollments and an isolated
ownership database for rehearsal. Enabling this on production is a migration
and requires separate approval.

1. Prepare generation zero as above. Use the unsynced generation receipt and
   enroll the source machine under the same name in the disposable hub.
   Confirm each machine and the trusted source before import. The operator
   establishes the initial link between the origin name and its enrollment.
2. Set `AM_HUB_DIRECTORY_IMAGE` to the absolute private compressed image path
   and `AM_HUB_DIRECTORY_SHA256` to its separately saved SHA-256 in the
   control service environment. Both settings are required together, alongside
   the existing private control configuration. The installer never sets them.
3. On first start the control service imports identity columns, the last known
   status and coordinator IDs into separate `directory_*` tables in the
   existing device store. This ordinary import needs SQLite deserialization support. A directory already activated by the transfer procedure needs only its stored pin. Subsequent
   starts require the original digest and use the stored index. They never
   replay the image over newer observations. Retain the image and receipt.
4. Wait for a fresh successful poll from each device. A pre-import report
   alone cannot confirm receipt of a relay. Under the same SQLite transaction
   a poll updates the authenticated device row, machine keys, status history,
   report cursor, command receipts and claims. An ambiguous identity, unsupported
   provider, changed enrollment or conflict rejects the poll as a whole.
   Retrying a matching report preserves IDs. Offline, unknown, stopped or omitted
   agents provide no current route. The local `HubStore.currentAgent(machine, pane)`
   reads the verified ID, with no new phone or device API.

Phone grants and user workstream state stay separate. The index cannot elect
a coordinator, send a command or authorize a transfer. On revocation the
machine name stays reserved to avoid linking a new device to historical work.
New names require an explicit local enrollment. If creating the credential
file fails, retry with a fresh path. File creation happens before database
commit. Keep any file left by a failed command private and do not use it.
Stop a rehearsal by retiring
its isolated home. Removing the settings from an indexed store disables
control on restart. Never roll a device database back over newer grants,
revocations, reports or command receipts. The single-machine restore tool
only restores the original registry, not the device store.
