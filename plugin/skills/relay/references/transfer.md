# Transfer procedure

Resolve the Project Atlas installation separately from the project being moved. In the full repository, see `docs/hub-plan.md` sections 5.2–5.4 for background. A copied plugin contains the instructions here. It requires a separate Project Atlas checkout for the commands. Use an installed release with the same helpers on the hub. Commands below run from the respective Project Atlas root. Use an owner-only scratch directory outside the project and set `umask 077`. Keep private reports out of Git.

## Preview the sending checkout

From the Project Atlas installation on the sender, use the exact Git checkout root of the task. Run this for a travel preview and before a transfer in either direction. It creates a temporary index outside the checkout and removes it after inspection.

```sh
node scripts/hub-relay-snapshot.ts --preview "$source_checkout"
```

Keep the output local. Compare the base and branch with the intended worktree. A null branch means detached HEAD. The `included` list describes proposed working file changes against that base. Staged versions stay behind. Ignored untracked files are absent. An explicitly staged addition is eligible even when ignored. Check `skipped` for private paths, large new files and unsupported types. Unchanged files already in the base remain there. Names alone cannot identify every secret.

If unrelated edits would travel, stop before registration or snapshotting. Preserve all local work. Use a task-specific checkout if one exists. If the preview fails, report why. Do not substitute the snapshot command or discard changes to get a clean status. A filtered checkout or a submodule may need separate inspection.

Retain `previewId` as `preview_id` for this checkout. It binds the observed paths and file metadata to the local checkout, branch and base. It does not prove content, permission to transfer or destination readiness. Recheck the actual snapshot before transport. If a guarded handoff reports a change, repeat the preview and review the differences. Do not automatically accept the new file list.

## Check the chat route

For the connected chat of a persistent agent (an `idea` in these commands and records), run this on the hub before pausing the source or changing ownership. Use the existing hub account, its normal configuration and a trusted checkout containing the helper. The command reads existing records only. Keep the output private.

```sh
node scripts/check-relay-chat.ts "$idea_id" "$source" "$destination"
```

Read the current owner, generation, active chat and any pending transfer. Match the worktree and source chat to the task. An empty list means the hub has no registration for this persistent agent. Resolve any existing transfer before starting another one. A preview checks the destination's enrollment and latest report. It cannot establish which chat will receive the work.

If the task depends on Project Atlas peer messages, append `--peer-workstream "$workstream_id"` to both checks. Take the workstream UUID from the sending task. Use the same registry as the hub service. Require `peerRequested: true` in the JSON and exit 0. Peer sends fail if the hub registry lacks the persistent agent, even when a chat is bound. Stop on a missing or unapproved agent, a missing or mismatched workstream, or unavailable peer storage. Do not create a replacement agent or transfer the registry during a preview.

For peer mail, verify the sender still has an authorized relationship to the persistent agent, the hub is running peer relay, the receiving reporter uses `--desktop --peer-mail`, and the matching inbox hook is installed. The database check cannot establish any of these runtime conditions. A buffered receipt alone does not prove the chat picked up a message.

For conversation from a phone, use native Codex on the receiving Mac. The separate Project Atlas phone grant controls a machine through the web page. It cannot verify the native chat. During preview identify the requested channel and report any unverified phone path without messaging a chat or changing grants.

If the user needs Project Atlas web controls on the receiving machine, append `--phone "$phone_id"` to both checks with the credential UUID from the hub. Never pass a token. Use the same registry as the hub service. A device grant and an active credential still need a separate phone test.

Exit 1 lists blockers. Exit 2 means the arguments or records could not be verified. On an older release without this command, verify the same facts read-only from the existing hub records. Resolve any missing evidence before moving the conversation. Do not enroll a device, grant access or switch to a code-only transfer without authority. An explicitly code-only move uses the ownership and snapshot checks without a chat.

## Prepare on the sender

These commands are for authorized transfers, after the preview. Read the hub ownership record using the operator's trusted channel. If a transfer exists, reconcile it before any new work. An absent binding is not permission to relocate agents or create a new registry. For an authorized first registration only, confirm the sole writer and the idea UUID. Choose one stable worktree UUID. Run the following on the hub, binding the reported source chat only if this transfer includes the persistent agent's chat.

```sh
node scripts/hub-relay-owner.ts register "$worktree_id" "$idea_id" "$source"
```

For the connected chat of a persistent agent, bind the exact source chat while ownership is stable. Use the generation from the current ownership record.

```sh
node scripts/hub-relay-owner.ts bind "$worktree_id" "$generation" "$source" "$source_chat"
```

Check the owner, generation, active chat and any pending transfer before proceeding.

```sh
node scripts/hub-relay-owner.ts status "$worktree_id"
```

The checkpoint requires three nonempty JSON strings, `task`, `done` and `next`.
Use separate nonempty strings for relevant `findings`, `evidence`, `decisions`
and `constraints`. Omit unused fields. Other input keys are discarded.

```json
{
  "task": "Fix the import retry",
  "done": "Reproduced a duplicate row",
  "next": "Make the insert idempotent and rerun the fixture",
  "findings": "Only retries duplicate rows",
  "evidence": "test/retry.ts",
  "decisions": "The unique key is undecided",
  "constraints": "Do not publish"
}
```

### Research evidence

When a decision depends on a research result, keep the rationale in its
original record. Pick one decision and its primary result for this transfer.
Review both files and the expected run or version with the sender. Only name
files already approved to travel. Never collect a personal map, private
History or other notes automatically. A normal untracked file can travel.
An ignored file can be absent even from `skipped`. Check the base as well.

Use relative paths from the exact checkout root. A link inside a Markdown
note is relative to that note. Resolve it to the approved original manually
and use the root-relative result in the checkpoint. Do not follow symlinks
or leave the checkout. If a file is missing or unsuitable, describe the gap
in `constraints` and hold the affected conclusion. Do not create a second
source of truth or force-add a private file.

For a supported pair, set these existing strings. Replace each placeholder
with the lowercase SHA-256 of the reviewed file bytes. For example, from
the sending root use `shasum -a 256 -- project-history/choice.md results/run.csv`
only after checking both paths and every parent are local and free of symlinks.
Get the expected run independently of the filename, such as from the
experiment record. Use the chosen ID exactly, including case.

```json
{
  "task": "Compare errors on the paired sample",
  "done": "Scored run R2",
  "decisions": "decision-v1 <decision-sha256> project-history/choice.md",
  "evidence": "run-v1 R2 <result-sha256> results/run.csv",
  "constraints": "Hold the ranking if R2 or its sample is uncertain. The test harness is independent.",
  "next": "Check coverage before ranking. Compare case IDs first."
}
```

Each reference occupies its entire field. The decision must be nonempty UTF-8
text. The original result must be a simple unquoted UTF-8 CSV or TSV table
with a first column named `run`, `run_id` or `version`, at least one other
column and one or more data rows. Each row must carry the same expected ID
and a value. IDs use 1–128 ASCII letters, digits, dots, underscores or hyphens
and start with a letter or digit. Both files must be distinct regular files
up to 1 MiB each. Hidden paths, private paths and links are unsupported.
Other formats or additional claims need separate manual source verification.

### Capture the checkpoint

Once the sender has stopped, capture the checkpoint and working files together.

```sh
node scripts/hub-relay-snapshot.ts --handoff "$source_checkout" --expect-preview "$preview_id" < "$checkpoint" > "$report"
```

Retain the original `checkpointSha256` separately. Check it against the
receiving receipt and the hub confirmation. It covers the checkpoint, base,
revision, relay ref and both path lists. Check the exact base, revision, relay ref, changed paths and skipped list. Review eligibility and sensitive content before transmitting anything. Ignore rules and path filters cannot recognize every secret. If a skipped file is essential, resolve the gap first. Do not copy credentials, transcripts, dependencies or the original staging area. A detached checkout gets a fresh relay ref. Keep the same report on retries.

## Transfer and verify

1. Verify the destination already contains the exact base commit. Stop if the transfer would include unreviewed history. For a push, check that the private Git remote has exactly one push URL on the intended Mac. Never push a private relay ref to a public forge.
2. Copy the reviewed report to the hub privately. With the current generation and a new transfer UUID, record the pending state on the hub. Keep both editors paused. Check that the current owner has not changed.

```sh
node scripts/hub-relay-owner.ts begin "$worktree_id" "$transfer_id" "$generation" "$source" "$destination" "$hub_report"
```

3. For a return without incoming laptop SSH, use **Fetch a return from the laptop** below instead of the push. Otherwise, on the sender use the ref and revision from the report and the previously observed ref value. An empty previous value requires an absent ref. After a lost response, read the destination ref before attempting anything again.

```sh
git -C "$source_checkout" push --no-follow-tags --recurse-submodules=no --force-with-lease="$relay_ref:$previous" "$private_remote" "$revision:$relay_ref"
```

4. Transfer the same report privately to the receiving machine. Receive into a fresh path. If a receipt was lost, use `recover` with the same arguments. Preserve any existing dirty or unbound checkout.

```sh
node scripts/hub-relay-snapshot.ts receive "$report" "$new_checkout" "$receiving_repo" "$transfer_id" > "$receipt"
```

For research, [check the received evidence](#check-the-received-evidence) now.
Repeat after recovery and on the return leg with the new transfer's files.

5. Check the receipt came from the intended machine and matches the transfer ID, path, revision and ref. Return it to the hub privately. If the source has a bound chat, obtain the exact receiving Codex or Claude chat ID before acceptance. A newly authorized receiving thread may wait read-only for ownership. Use no placeholder IDs. If unavailable, leave the move pending or cancel it safely.
6. A Codex-created receiving thread can be absent from the ordinary desktop report even when it is running. For an authorized synthetic or real handoff only, follow **Select a receiving thread** below. Never enable visibility during a preview.

7. For a bound conversation, verify the pending transfer and exact receiving chat on the hub immediately before acceptance. Repeat the peer and phone options used in the preview, with the same identifiers.

```sh
node scripts/check-relay-chat.ts "$idea_id" "$source" "$destination" "$worktree_id" "$transfer_id" "$receiving_chat"
```

Require exit 0 and match the source chat, worktree and generation to the checkpoint. This checks a recent report on the intended machine. It cannot prove the writer is paused or that the chat acknowledged the task. If a report is missing or access changes, keep both writers paused and recheck or cancel. The hub CLI rechecks the exact receiving chat under a device-store lock before committing a new bound acceptance. If the store is busy, check status and repeat the preflight before retrying with the same transfer ID. Phone and peer checks remain separate.

On the hub, append the receiving chat ID only for a bound chat. Acceptance changes the owner and active chat together.

```sh
if [ -n "${receiving_chat:-}" ]; then
  node scripts/hub-relay-owner.ts accept "$worktree_id" "$transfer_id" "$destination" "$hub_receipt" "$receiving_chat"
else
  node scripts/hub-relay-owner.ts accept "$worktree_id" "$transfer_id" "$destination" "$hub_receipt"
fi
node scripts/hub-relay-owner.ts status "$worktree_id"
```

8. Require no pending move, the intended writable machine, the expected advanced generation and the right chat binding. For a new bound Codex transfer, [confirm the receiving thread](#confirm-the-receiving-codex-thread) before edits. Only then resume the destination with the verified checkout and checkpoint. Read back its host, revision and first result or next action. A message to the old chat, an idle pane or an earlier acceptance is insufficient.

## Check the received evidence

For a tagged checkpoint, `receive` and `recover` compute `research` on the
receipt independently of ownership. On the intended receiver, before any
edits, recheck from the exact new checkout. Use absolute paths to the trusted
manager installation, the private report and the local receipt. Compare the
receipt digest with the sender's original and verify its transfer, checkout
and revision. Do not rely on a saved verdict or a default checkout's history
notification. The receiving chat must know any holds before work resumes.

```sh
(cd "$new_checkout" && node "$manager/scripts/hub-relay-snapshot.ts" check-evidence "$report" "$receipt" "$transfer_id")
```

- Exit 0, `matched`, confirms the referenced bytes in the checked-out revision
  and on disk, and the run ID in every row. Read the decision and original
  rows in this checkout. Compare the rationale, sample, version and result
  with the task before using them. A matching file can still support the
  wrong interpretation. State what remains and the next safe action.
- Exit 2, `hold`, means the references are absent, incomplete, unavailable,
  changed, unsupported or disagree on the run. Legacy checkpoints without a
  check are unverified. Hold the affected conclusion and report the gap.
  Resume unrelated authorized work only after ordinary acceptance and any
  required chat confirmation. Never fetch outside evidence automatically.
- Any other failure means the check did not complete. Stop and reconcile the
  report, receipt, transfer and checkout before proceeding. Do not repair a
  mismatch by changing the report, editing a received checkout or reusing an
  earlier receipt.

This check cannot accept a transfer, approve work or replace the receiving
chat's acknowledgment. A new return requires its own checkpoint and review.

## Confirm the receiving Codex thread

For a new bound Codex handoff, use matching reviewed helpers on both machines.
After acceptance, check the returned `confirmation` for this transfer against
the original `checkpointSha256`. The hub supplies a fresh `challenge`.
Send it and the verified report location to the exact receiving conversation
over the authorized native channel. Ask that chat to name its machine, current
revision and first concrete next action, and to run the command below **before
editing**. Use the absolute path to trusted Project Atlas code outside the
received repository. This command runs from the root of the received checkout.

```sh
node "$manager/scripts/hub-relay-snapshot.ts" acknowledge "$report" "$transfer_id" "$challenge"
```

Check the actual reply came from that Codex thread on the destination and
matches the checkpoint. Never set or forward `CODEX_THREAD_ID` yourself.
The command reads it locally, checks the Git receipt and returns a compact
JSON acknowledgment. The challenge correlates a reply with this acceptance.
It is not a signature or a substitute for authenticating the conversation.
Check the next action against the user's constraints. Save only the returned
JSON in a new private file on the hub, outside the checkout.

```sh
node scripts/hub-relay-owner.ts confirm "$worktree_id" "$transfer_id" "$destination" "$ack"
node scripts/hub-relay-owner.ts status "$worktree_id"
```

Require a recorded `confirmedAt`, the same transfer ID, current generation,
writable destination and active chat, and no pending handoff. Then let the
receiver continue and check its first progress. Historical confirmation never
establishes current liveness. If confirmation fails after acceptance, ownership
is already on the destination. Keep the sender paused. Read status before
retrying with the same acknowledgment. Do not cancel an accepted transfer or
reset a dirty checkout to reproduce the receipt. A new transfer, even one
later cancelled, invalidates the old confirmation. For a legacy or non-Codex
handoff without this protocol, independently verify actual receiver progress
and the current ownership record. Never infer acknowledgment from a poll.

## Verify the destination before departure

After checking progress, verify any requested phone path. For native Codex, give the user the exact destination host and thread link. Have them send a fresh, nonsecret phrase from the phone asking for an echo only. Verify the new turn and echo in that same thread on that host and have the user confirm seeing the answer. Avoid interrupting a busy turn. For Project Atlas web access, verify the requested control page and machine with the user. Repeat the same `--phone` checks for that route. Never substitute one channel for another or grant new access.

A CLI app server and the native app can disagree about whether a thread is loaded. A saved transcript, a matching title or directory, and a single server reporting an unloaded thread cannot establish a free writer. If ownership is uncertain, keep the sender paused and reconcile the exact session. Do not resume a second copy to test it.

For a bound Codex transfer, run the following read-only check on the hub after the receiving reporter polls again, immediately before reporting readiness. Use the original transfer direction, the exact receiving pane and the original report's `checkpointSha256`. Append the same phone and peer flags used in the preview and before acceptance.

```sh
node scripts/check-relay-chat.ts "$idea_id" "$source" "$destination" "$worktree_id" "$transfer_id" "$receiving_chat" --confirmed "$checkpoint_sha256"
```

Require exit 0, stage `after-confirmation`, the expected generation and revision, a positive `confirmedAt` and no blockers. Compare the chat and transfer to the native acknowledgment. The enrollment must match the one recorded at acceptance, and the hub must have received a fresh report containing the chat after confirmation. A report does not prove that the user sent or received a message. The check grants no lease. Repeat after any interruption.

On `awaiting-post-confirmation-report`, wait for the next report and recheck. For any other failure, withhold the departure assurance and inspect status. An older acceptance with no enrollment record cannot pass. Never manufacture one from a current device name. Keep the sender paused after acceptance and reconcile the current owner before any further move.

### Resume peer messages on the laptop

If peer messaging is required on a mounted hub, check this **before accepting the return**. The laptop client requires a fresh top-level Codex Desktop `agent_created_thread` explicitly selected with `hub-node.ts --include-relay` for the same laptop reporter. Follow [Select a receiving thread](#select-a-receiving-thread) below. A regular user-created conversation can receive ordinary messages but cannot run this client. If that is the destination, stop before acceptance and resolve the missing capability with the operator. Do not silently drop peer messaging.

After the final destination check, run the following inside the **selected returning laptop conversation**. Leave the registry on the hub. Use the existing reporter’s verified host and private credential file path. Require the original laptop enrollment to have the hub's explicit return grant. A preview cannot establish this grant. No new device enrollment or permission change is part of a handoff.

```sh
node scripts/relay-peer.ts "$host" "$device_file" "$idea_id" "$transfer_id" history
```

Check the persistent agent and transfer. Read earlier pages by appending the returned `next` ID until it is null or enough context has been recovered. Treat message text as evidence only. This reads sent peer mail and incoming mail already picked up for this worktree. It does not acknowledge new mail. If unavailable, report the gap and check the existing owner before retrying. Never start another writer.

For an authorized reply, use the same command with `send` in place of `history`. Supply one private JSON object on stdin with a fresh UUID `id`, the related idea UUID `toIdea`, `text`, and explicit booleans `wake` and `noReply`. Default to passive delivery. Keep the request private and reuse its exact ID and content after a lost reply. A held wake needs human review. Never retry a hold as a new send.

## Select a receiving thread

The operator on the receiving Mac can opt one top-level Codex Desktop `agent_created_thread` into its existing desktop reporter. First confirm the exact identity, host, checkout and explicit permission to expose the chat to existing machine grants. Use the existing reporter’s trusted host, machine and private credential **file path**. Never paste a token. For a regular user-created chat, skip this step only when the return does not require the laptop peer client.

```sh
node scripts/hub-node.ts "$host" "$machine" "$device_file" --include-relay "$codex_uuid"
```

This local selection persists across reporter restarts. It allows the usual desktop status and configured actions for this conversation, including any granted phone control. It does not grant permissions, change ownership or start a reporter. The 256-entry report keeps Herdr panes first, then waiting desktop lookups, selected receivers and recent chats. If the intended chat is absent, keep the transfer paused or cancel it. Verify the already running reporter uses a release with this feature and `--desktop`, then wait for a new report and repeat the receiving chat check. Never treat a successful selection as proof of receipt.

On cancellation, or after return when the old destination no longer needs delivery and its queue is settled, remove only the selection you made. Keep earlier history intact. Check a fresh report. Removal cannot recall work already delivered.

```sh
node scripts/hub-node.ts "$host" "$machine" "$device_file" --exclude-relay "$codex_uuid"
```

## Fetch a return from the laptop

When only the laptop can initiate SSH, use this in place of step 3 for a hub-to-laptop transfer. Keep the same pending transfer, report and ownership checks. Leave incoming SSH on the laptop unchanged. The hub needs no laptop remote.

Use the current transfer UUID, full commit ID and exact `refs/relay/…` ref from the reviewed snapshot and pending record. Confirm the laptop already has the base. On the hub, advertise the return under a fresh temporary ref in the private source repository. Never push or mirror this ref to a forge.

```sh
offer="refs/relay-offers/$transfer_id"
git -C "$source_checkout" update-ref --no-deref "$offer" "$revision" ""
```

On the laptop, set `expected_url` independently from the trusted project setup. It must be the private SSH destination for this project. Use the full hexadecimal base and revision from the reviewed report. Check the local destination ref before fetching. Stop on a symbolic ref.

- For a new ref, explicitly set `previous` to the empty string.
- A named branch reuses its ref on later returns. Only retire the old value after verifying the previous transfer for the same worktree, ref and destination has finished and no checkout still needs that ref for recovery or dispatch. Set `previous` to the full revision from that transfer's saved receipt. Require the local ref to match it. Never take an unknown current tip as authorization to overwrite it.
- On a retry, if this transfer already installed the exact reviewed ref, verify the transfer ID and ownership record and continue to step 4. Do not replace another transfer's ref. If the old receipt is unavailable or still needed, leave both editors paused.

Run this block in a separate shell with the variables set. Stop on any failure. The final command compares the previous revision again before updating the ref.

```sh
set -eu
offer="refs/relay-offers/$transfer_id"
test -n "$expected_url"
test -n "$private_remote"
test -n "$transfer_id"
for oid in "$base" "$revision" "${previous:-$base}"; do
  case "$oid" in *[!0-9a-f]*) exit 1 ;; esac
  test "${#oid}" = 40 || test "${#oid}" = 64
done
case "$relay_ref" in refs/relay/?*) ;; *) exit 1 ;; esac
git check-ref-format "$relay_ref"
git check-ref-format "$offer"
if git -C "$receiving_repo" symbolic-ref -q "$relay_ref" >/dev/null; then exit 1; else test "$?" = 1; fi
if test -n "$previous"; then
  test "$(git -C "$receiving_repo" rev-parse --verify "$relay_ref")" = "$previous"
fi
actual_url=$(git -C "$receiving_repo" remote get-url --all "$private_remote")
test "$actual_url" = "$expected_url"
GIT_NO_LAZY_FETCH=1 git -C "$receiving_repo" cat-file -e "${base}^{commit}"
advertised=$(git -C "$receiving_repo" ls-remote --refs --exit-code "$private_remote" "$offer")
test "$advertised" = "$(printf '%s\t%s' "$revision" "$offer")"
git -C "$receiving_repo" fetch --no-tags --no-write-fetch-head --no-recurse-submodules --refmap= "$private_remote" "$revision"
git -C "$receiving_repo" update-ref --no-deref "$relay_ref" "$revision" "$previous"
```

Some servers refuse fetches by commit ID even when the tip is advertised. If that happens, keep both editors paused. Do not broaden the fetch.

Resume at step 4 using the laptop's receiving repository and a fresh checkout. After confirmed acceptance or cancellation, remove only this transfer's temporary offer on the hub if it still points to the reviewed commit. Preserve the received relay ref used by checkout recovery. Recompute the offer name from the same transfer UUID before cleanup.

```sh
offer="refs/relay-offers/$transfer_id"
git -C "$source_checkout" update-ref --no-deref -d "$offer" "$revision"
```

## Interruptions

If the receiving checkout exists but the receipt was lost, run this on the receiver before any edits. Use the original paths and transfer ID.

```sh
node scripts/hub-relay-snapshot.ts recover "$report" "$new_checkout" "$receiving_repo" "$transfer_id" > "$receipt"
```

For research, repeat [the evidence check](#check-the-received-evidence)
with the recovered receipt before continuing.

While pending, keep both writers paused. The source operator may cancel only before acceptance after proving the receiver cannot write. Record that cancellation on the hub.

```sh
node scripts/hub-relay-owner.ts cancel "$worktree_id" "$transfer_id" "$source"
```

Re-read the current generation and writable machine before resuming. Once accepted, return by making a new reverse transfer. Never restart the source solely because the receiver went offline.
