# Hub plan

Written 14 Dec 2026 from an architecture audit and an interview with the user. Each decision below is the user's, unless it is marked as a recommendation.

PRs #134–#141 added the installer, watcher, scoped access and device reporting. A verified read-only phone connection is the first deployment milestone. Device control, production registry migration and the coordinator move remain separate steps. The phase 6 work below supports disposable rehearsals while the first three phases are being set up.

## 1. Goal

Agent Manager runs today on one Mac and assumes that one machine in many places. The goal is a small, always-on **hub** that keeps the record and the access while the laptop is offline.

The hub is a relay. It does not do the heavy work.

- The user works on a laptop that they carry between home and work. The laptop has the best CPU, so coding agents run there.
- The hub is a Mac that stays on at home.
- Long, unattended runs (for example Codex goal mode) can run on a shared CPU server at work.
- Experiment compute runs on Slurm clusters through `sbatch`. No agents run on the clusters.

## 2. Machines and roles

| Machine | Role | Runs |
|---|---|---|
| Laptop | Workshop (default place for agents) | Desktop apps, herdr, coordinator, workers, builds and tests |
| Hub | Relay, record and access | Agent Manager server, Tailscale, job watcher, notifications, Codex remote-control daemon, empty herdr for relayed agents |
| CPU server | Long unattended runs | Goal-mode agents that must continue while the laptop is offline. The user chooses this per task |
| Slurm clusters | Compute | Slurm jobs only |
| Phone | Remote view and control | The hub page over Tailscale, Codex remote for chat with Codex sessions |

Rule: the hub runs no coding agents, builds or tests, except agents relayed to it in an emergency (section 5) and the coordinator after phase 5 has been verified. If the hub starts heavy work, it stops being lightweight. The server alone uses little memory and CPU, so a home Mac is enough.

## 3. Decisions

| Topic | Decision |
|---|---|
| Why a hub | Work state survives the laptop being offline, one view of all machines, check in from anywhere, access to bigger machines |
| Hub hardware | Home MacBook Pro on AC power with the lid open, FileVault on and idle system sleep off |
| Network | Tailscale on laptop, hub and phone. The hub page is not exposed to the internet |
| Lid closed | Default: agents on the laptop pause, cluster jobs continue. Long runs that must continue start on the CPU server from the beginning |
| Offline laptop | Agents keep working. The page and messages catch up on reconnect. No offline copy of the registry on the laptop |
| What syncs | Agent status and messages (through the hub registry), code (through git) |
| What does not sync | Agent chat history, secrets, dependency folders, large data |
| Access on the hub | Cluster SSH, a logged-in browser, GitHub. Each use is a named, logged action |
| Access on the laptop | Unchanged for now. Laptop agents keep their own GitHub and SSH access |
| Experiment loops | Codex goal mode decides when to stop. Agent Manager adds no stop rules. The agent may change settings and code, on its own branch only |
| Phone | Full control: view, read results, approve or stop, send instructions. Needs gaps 1 and 5 fixed first (section 8) |
| Phone chat with agents | Reuse Codex remote control where it works (section 6) |
| Notifications | Start with three events (cluster job ends, agent needs approval, message for the user). Reassess after one week |

## 4. Gaps in the current code

These are the single-machine assumptions found in the audit, most serious first.

1. **Network.** The server binds `127.0.0.1` and accepts only `localhost` Host headers (`server/main.ts`). Hooks and the skill use `localhost:7777`. Other machines cannot reach it.
2. **Agent keys.** A herdr agent key is `herdr:<pane_id>` (`server/snapshot.ts`). Pane IDs repeat on each herdr server, so keys from two machines collide. A fix needs a machine part in the key and a registry migration. The user must approve the migration first.
3. **One herdr socket.** `server/main.ts` defines one local herdr socket (`HERDR_SOCKET`) and uses it for herdr calls. It also passes that socket to other modules that call herdr. Dispatch has no target machine. Remote herdr exists only as the read-only M4a inventory (`server/remoteInventory.ts`), which is kept out of reconcile and dispatch on purpose.
4. **Desktop apps are local.** Readers open local paths (`~/.claude`, `~/.codex`, Antigravity databases, usage files). Wakes use the local `codex queue` CLI and a local Claude socket. Open and focus act on the server's own machine.
5. **One token.** All agents and the page share one token. On a hub, that token would control terminals on every machine. Each machine needs its own token, limited to that machine. Revocable phone credentials exist (`server/phoneCredentials.ts`), but they give access only to the read-only M4c phone view (`server/phoneServer.ts`, `GET` and `HEAD` only). Full control from the phone needs a write scope for phone credentials.
6. **Paths.** Workstream folders, worktrees, `git diff --stat` in handoffs and experiment log roots are local paths with no machine.

Smaller items:

- Compare timestamps from other machines by the hub's receive time, not the sender's clock.
- Send notifications to the phone, not to the hub's screen.
- Read usage limits once per account, not once per machine.
- Show "machine offline" apart from "agent stopped".
- Keep the private SSH control sockets of `server/remoteHerdrRunner.ts`. They are keyed by the pinned host key and stored in a private directory, so host-key pinning cannot be bypassed through a shared control socket. To limit logins, keep one persistent control connection per machine inside that private directory.
- Snapshot size grows with each machine. A pending fix (PR #127) makes the triage revision stable for a focused herdr pane, which reduces the base load.

## 5. Sync and relay

### 5.1 Principle

Do not mirror folders between the laptop and the hub. Each kind of data moves in its own way.

| Data | Method |
|---|---|
| Code, including uncommitted work | Git snapshot pushed to the hub (5.2) |
| Dependencies (`node_modules`, build output) | Rebuilt on the hub (`npm ci` once per repo, then reused) |
| Secrets (`.env`, tokens) | Never sent. The hub keeps its own copies |
| Agent chat history (`~/.claude`, `~/.codex`) | Never sent. A handoff note replaces it |
| Large data and results | Stay on the cluster. Fetch summaries and figures only |
| Agent status and messages | The hub registry is the only copy. The laptop reports to it |
| Non-git folders (notes, papers) | Optional: Syncthing for a few folders the user chooses |

Reasons not to mirror whole folders: mirroring `.git` while two machines write can corrupt it, a repo with many worktrees and large dependency folders is slow to mirror, and two machines can edit the same file with no warning.

### 5.2 Relay to the hub ("I have to leave")

For each laptop worktree that has a running agent:

1. The agent stops at a safe point.
2. Snapshot the whole working tree (changed, new and deleted files) into a commit. Build it with a temporary index file, so the user's branch, staging area and files do not change. Skip untracked files larger than 50 MB and list them in the handoff note.
3. Push the commit to the hub's git remote, over Tailscale, as `refs/relay/<branch>`. Do not push it to GitHub. Half-finished work stays between the user's machines.
4. Write a handoff note: task, what is done, what is next, skipped files. Dispatch already builds handoff blocks with `git diff --stat`.
5. The hub creates a worktree from the snapshot and starts a fresh agent with the note, linked to the same idea.

Relay back uses the same steps in the other direction.

Expected time: 10 to 30 seconds after the one-time setup, mostly the agents stopping. A relayed agent knows only what the handoff note says.

Use the [relay skill](../plugin/skills/relay/SKILL.md) for a guided handoff, or use the snapshot helper on the sending machine after the agent reaches a safe point. On a detached checkout the helper proposes a fresh `refs/relay/detached-<uuid>` without creating a branch. Keep the original report for retries. The receiving checkout contains the working versions of files. Staging choices remain on the sender.

```sh
node scripts/hub-relay-snapshot.ts /path/to/worktree
```

The JSON report gives the base commit, local snapshot commit, proposed relay ref, changed paths, and paths skipped by the snapshot helper. The helper takes file contents from disk and keeps the original staging area, branch, and worktree intact. It omits Git-ignored untracked files, common private paths, and new files larger than 50 MB. The shared sender and receiver filter covers known transcript and session directories, Agent Manager’s private state, and credential files including `.git-credentials` and `.npmrc`. Both sides also exclude `.envrc`, `.pgpass`, Docker and Kubernetes credentials, `.gnupg`, `credentials.json` and common key stores. The build directories `dist` and `dist-fixture` are excluded at the root. Project files such as `.claude/launch.json` and `src/dist/parser.ts` remain eligible. Review the changed files and the skipped list before transfer, especially when project-specific filenames can contain sensitive data.

For an agent handoff, the sender can add a short checkpoint to that same report. Save a private JSON file outside the worktree with the task, completed work and next step. Include relevant findings, evidence, unresolved decisions and constraints in optional string fields named `findings`, `evidence`, `decisions` and `constraints`.

```json
{
  "task": "Make the import resume after an interrupted sync.",
  "done": "Saved the cursor after each accepted batch. The unit test is written.",
  "next": "Run the interruption test and check that a retry resumes at the saved cursor."
}
```

Generate the report once, with both input and output outside the source checkout.

```sh
node scripts/hub-relay-snapshot.ts --handoff "$source_worktree" < "$checkpoint" > "$report"
```

Send that report over the private connection and use it for the ownership and checkout commands below. After acceptance, give the receiving agent the report's `handoff`, `changed` and `skipped` fields. The note comes from the sender and does not grant editing ownership.

A new handoff includes a SHA-256 digest binding its note, Git revision, base, ref and file lists. Use matching reviewed helpers throughout a transfer. The hub records the digest at begin and checks the checkout receipt against it on acceptance. For a bound Codex transfer, [confirm the receiving chat](../plugin/skills/relay/references/transfer.md#confirm-the-receiving-codex-thread) through the native channel after acceptance, before editing. The operator ledger stores checksums, a challenge and confirmation time. It does not store the note, private checkout path or proof of ongoing liveness. A failed confirmation leaves ownership unchanged. Older receipts have no recorded confirmation.

Before pushing, check the reported base on the receiving machine. A push to a repository missing the base can transfer earlier commits outside the reviewed snapshot.

```sh
git -C "$receiving_repo" cat-file -e "${base}^{commit}"
```

If the base is missing, fetch published commits through the receiving clone’s normal repository setup. For local-only commits, review the missing history and transfer those commits privately before repeating the check.

Snapshot preparation is local. The operator still controls the private ref transfer and confirms the ownership change. On the receiving machine, use the snapshot JSON report after the private Git ref arrives.

```sh
node scripts/hub-relay-snapshot.ts receive /path/to/report.json /path/to/new-worktree /path/to/receiving-repo
```

The receiver checks the reported ref, revision, base, and changed paths before creating a new detached checkout. Before issuing a receipt, it verifies that the new checkout is full, clean, detached at the reported revision, and belongs to the receiving repository. The operator confirms the sending agent has stopped before opening the new checkout for editing. Agent startup and ownership transfer remain separate from this command.

For the two-machine rehearsal, use a disposable branch and a private Git remote verified to point at the receiving machine. Check that the named remote has a single push destination on the intended receiving machine. Use the report's revision and relay ref. Read the receiving ref first, then pass its previous revision to Git's explicit lease. An empty previous revision means the ref must be absent.

```sh
git -C "$source_worktree" push --no-follow-tags --recurse-submodules=no --force-with-lease="$relay_ref:$previous" "$private_remote" "$revision:$relay_ref"
```

If the push response is lost, read the receiving ref again. An exact match confirms the transfer. If a different revision is present, resolve who owns that update before retrying. Give the destination agent ownership only after the receiving checkout verifies the report and the source agent has stopped. For the return trip, take a new snapshot on the hub after the agent stops. A detached checkout gets a unique relay ref. If SSH is available only from laptop to hub, [fetch the return from the laptop](../plugin/skills/relay/references/transfer.md#fetch-a-return-from-the-laptop) after recording the reverse transfer. Otherwise use the same push procedure in reverse. On the laptop, choose a fresh checkout path for the return and start the agent there after acceptance. The original laptop checkout retains its branch, staged changes and working files.

### 5.3 Ownership

One machine owns a worktree at a time. When a worktree is relayed, the registry records the hub as its owner, and the laptop copy is read-only until it is relayed back. This prevents edits on both machines.

The hub operator records the ownership transaction locally.

1. The sending agent stops at a safe point and the sender records the handoff against the current worktree owner and an ownership generation. The handoff identifies the idea, source and destination machines, exact Git revision, and a unique transfer ID. While acceptance is pending, keep the source paused.
2. The destination prepares the exact snapshot and acknowledges the same transfer ID and revision. The hub changes the owner and advances the generation in one transaction, only if the source and generation still match. The destination starts the agent after reading back that change. Replaying the same acceptance returns the recorded result.
3. On an interrupted transfer, read the hub's ownership record before starting either editor. An expired connection or an offline report gives no evidence that an agent stopped. The sender can resume only after the hub confirms cancellation before acceptance. After acceptance, a new transfer in the opposite direction returns ownership.

Run the following on the hub. Assign one UUID to the logical worktree and reuse it on the return trip. Use the existing idea UUID. Before registration, confirm which machine has the only active editor. Keep the hub ownership database in the hub account. All operators use that same database, including when the laptop is the destination.

```sh
node scripts/hub-relay-owner.ts register "$worktree_id" "$idea_id" laptop
node scripts/hub-relay-owner.ts status "$worktree_id"
```

After the source stops, save its snapshot JSON as a private file outside the worktree. Use the generation from status and a fresh transfer UUID. Keep the same ID across retries. Record the handoff before transferring the ref.

```sh
node scripts/hub-relay-owner.ts begin "$worktree_id" "$transfer_id" "$generation" laptop hub "$report"
```

While pending, both editors stay paused. On the destination, pass the transfer UUID to the receiver and save its JSON output outside the checkout.

```sh
node scripts/hub-relay-snapshot.ts receive "$report" "$new_checkout" "$receiving_repo" "$transfer_id" > "$checkout_receipt"
```

If the checkout was created but its receipt was lost, run the same command with `recover` in place of `receive` before either editor starts. Recovery verifies the current relay ref, transfer ID saved in the worktree’s Git metadata, checkout location, receiving repository, detached revision, and clean working tree. Recovery requires the same canonical directory and filesystem identity for the checkout and its Git metadata. The receiver withholds a receipt if Git marks any tracked file `assume-unchanged` or `skip-worktree`, since those flags can hide local edits. Preserve the original files and use a fresh checkout in that case. The receiver saves a provisional binding before checking file contents. Recovery can finish an interrupted validation with that binding once the checkout passes all checks. If the checkout moved, the metadata predates these checks, or neither a provisional nor a final binding exists, keep both agents paused and run `receive` into a fresh directory. A successful `recover` prints a replacement receipt without recreating or resetting the checkout.

The receipt identifies the transfer and the exact revision that was checked out. Bring that receipt to the hub operator over the private connection. The operator confirms the destination and records acceptance. For a worktree with a bound idea chat, include the receiving chat ID as shown in section 5.4. The following command applies to a worktree without a bound chat.

```sh
node scripts/hub-relay-owner.ts accept "$worktree_id" "$transfer_id" hub "$checkout_receipt"
node scripts/hub-relay-owner.ts status "$worktree_id"
```

Start the destination agent only if the current record names its machine as `writableMachine` at the accepted generation. A replay can return an earlier transfer along with a newer current owner. Use the current record for restart decisions. To abandon a pending handoff, use `cancel "$worktree_id" "$transfer_id" laptop` with the same command, then read status before restarting the source. Both acceptance and cancellation advance the generation. For the return trip use the new generation, a new transfer UUID, and reverse the machines.

This local operator workflow records ownership. The operator is responsible for stopping and starting agents and for verifying the receipt came from the intended machine. The ownership command can bind the receiving chat as part of acceptance. Section 5.4 describes sending an idea message from the hub control page.

### 5.4 Idea threads in a relay

**Decision.** When an idea moves to another machine, its receiving chat becomes the only destination for new messages addressed to that idea. Earlier chats stay linked to the idea as history. A sender can still address an earlier chat explicitly.

The hub must identify the exact receiving chat on its machine. Machine ownership alone cannot select a chat. On an accepted transfer, record the receiving chat as active and retain the former active chat as history. Cancellation keeps the source chat active. A repeated acceptance must preserve the same result, including after a later return transfer.

During a pending transfer, the hub holds new deliveries to the source chat in both the phone and peer queues. Other chats keep receiving messages. Acceptance or cancellation releases the hold without redirecting messages already addressed. An offer already returned to a reporter can still be in flight, and a local hook can have buffered mail. Before taking a snapshot, stop the source agent, check for pending deliveries, and keep the original worktree read-only after acceptance.

For each new idea message, resolve the active chat once and persist that destination with the message. If the receiving machine is offline, keep the message for that chat. Messages already addressed before the handoff keep their original destination. Worker assignments remain independent of the active idea chat.

For a guided chat handoff, use the [read-only chat check](../plugin/skills/relay/references/transfer.md#check-the-chat-route) before pausing the sender and again with the transfer and receiving chat before acceptance. The first check works without a worktree registration. The second checks the pending direction and generation, source binding, destination report less than 45 seconds old and exact desktop chat. Add the phone credential ID only when verifying phone access. These are observations. The operator must still verify the checkout, stop the source, confirm the current record after acceptance and get an acknowledgment from the receiver.

On the hub, bind the idea’s current Codex or Claude desktop chat before starting its first chat handoff. Copy the exact chat identifier from its machine report. For an existing worktree, use the current ownership generation.

```sh
node scripts/hub-relay-owner.ts bind "$worktree_id" "$generation" laptop "$source_chat"
```

On acceptance, append the receiving chat identifier (for example `codex-app:<session-id>`) to the command in section 5.3. Reuse that identifier if the response is lost. For a new bound acceptance, the operator CLI locks the existing device store and requires a current destination report with exactly one matching recent, active or working chat. Missing, stale or busy reports leave the transfer pending. Check status before retrying. A replay of a committed acceptance needs no new report. The hub commits the active chat and worktree owner together. Status lists the active chat and all earlier linked chats with their machines. A worktree carrying only code can still use the original acceptance command.

```sh
node scripts/hub-relay-owner.ts accept "$worktree_id" "$transfer_id" hub "$checkout_receipt" "$receiving_chat"
```

On the authenticated hub control page, **Message idea** queues a message for the active chat. A machine grant is required at enqueue and delivery. A phone credential can have 32 waiting idea messages across all machines. They wait up to seven days for the named chat. Revoking the grant or reaching the deadline clears the waiting text. A lost delivery response enters the existing uncertain-delivery workflow. Direct chat controls continue to address the selected machine and chat.

The hub’s peer mailbox also resolves idea-addressed sends through this binding. Use the hub registry that owns the idea graph. Each receiving machine runs the desktop reporter with `--desktop --peer-mail` and installs the inbox hook from the matching full checkout. The separate peer mail poll uses the enrolled machine credential, including its original enrollment when an exchange was created. Phone credentials remain scoped to phone controls.

A passive peer send is buffered until the receiving chat picks it up at its hook. A wake-enabled peer send follows the existing wake budget and hold rules before the reporter can receive it. The reporter buffers the peer message and requests a wake only for an authorized wake-enabled exchange. Earlier chats remain explicitly addressable through direct chat controls. A standalone laptop registry uses its own local idea graph.

**Acceptance checks for the laptop**

1. Relay an idea from chat A to chat B. Send a new message addressed to the idea and verify exactly one delivery to B. Confirm A is still listed in the idea’s history.
2. Send another idea message while B’s machine is offline. Reconnect B and verify that only B receives it. A message explicitly addressed to A still targets A.
3. Cancel a pending return and confirm B remains active. Complete a fresh return to A and confirm new idea messages reach only A. Both chat links survive a restart and replay of the earlier acceptance.

### 5.5 One-time setup

- A clone of each repo on the hub, with dependencies installed.
- A `hub` git remote on the laptop for each repo.
- Tailscale on both machines.

## 6. Phone access and Codex remote

- The existing phone view (M4c, `server/phoneServer.ts`) is a separate read-only listener with revocable phone credentials. Over Tailscale it gives status from anywhere with no new code.
- Full control from the phone (approve, stop, send) needs gaps 1 and 5 fixed: the hub page must accept requests from Tailscale, and phone credentials need a write scope. Until then the phone is read-only.
- For chat with Codex sessions, reuse Codex remote control instead of building chat into the page. Codex CLI 0.177.4 has `codex remote-control start` (app-server daemon with remote control), `codex remote-control pair` (pairing code) and `codex --remote <ws or wss address>` (attach a terminal to another machine's app-server). These commands are marked experimental.
- Known limits: Codex only (Claude Code has its own Remote Control). Pairing probably goes through the OpenAI account, so traffic passes through OpenAI's service. It is not known if remote control reaches Codex sessions in herdr panes or only sessions started by the daemon.

## 7. Security

- Cluster SSH keys, the logged-in browser and GitHub access live on the hub. Agents ask the hub for named actions. Each action is logged.
- The browser starts read-only. An action that sends, submits or posts needs the user's approval, for example from the phone. Start the browser only when an action needs it.
- Per-machine tokens, each limited to its own machine, and a write scope for phone credentials (gap 5).
- Remote SSH keeps host-key pinning and private control sockets (section 4).
- Goal-mode loops work on their own branch, never on `main`. Cluster jobs go through hub actions, so each job is logged.
- No agents on cluster login nodes. Use Slurm allocations.

## 8. Phases

1. **Hub base.** FileVault, sleep off, Tailscale, Agent Manager server on the hub. The existing read-only phone view (M4c) over Tailscale gives status from the phone.
2. **Job watcher and notifications.** Poll `squeue` on each cluster about once a minute over one SSH connection per cluster. Record job end and failure. Send the three starting notifications.
3. **Codex remote.** Start the remote-control daemon on the hub and on the CPU server. Check whether it reaches herdr sessions, on a session that is not important.
4. **Network and tokens.** Fix gaps 1 and 5: accept requests from Tailscale, per-machine tokens, and a write scope for phone credentials. After this phase the phone has full control.
5. **Laptop reports to the hub.** A small node process on the laptop runs the readers, sends status and messages to the hub, runs wakes and Open locally, and buffers while offline. Needs gaps 2, 4 and 6 fixed. Only the reversible migration rehearsal is approved. Live migration requires separate approval. After verifying phase 5, move the coordinator to the hub and confirm that only one coordinator is active before resuming dispatch.
6. **Relay.** Git snapshot relay (section 5), worktree ownership and the active idea thread. Build this after phases 1 to 3 are in use, because "close the lid" plus starting long runs on the CPU server may cover most cases.
7. **Remote herdr.** Machine-aware dispatch for the CPU server and the hub (gap 3). Start with the [read-only destination check](hub-dispatch.md).

## 9. Open questions

1. Does Codex remote control reach Codex sessions in herdr panes on both the hub and the CPU server? A remote desktop app chat alone cannot establish this.
2. A "Relay to hub" button, or is "close the lid" plus starting long runs on the CPU server enough? Decide after using phases 1 to 3.

## 10. Non-goals

- The hub runs no builds or tests. Only emergency relays and the coordinator after phase 5 can run agents there.
- No folder mirroring of git repos. No sync of agent chat history.
- No offline copy of the page or registry on the laptop.
- No agents on cluster login nodes.
- No change to laptop access (GitHub, SSH) in this plan.
