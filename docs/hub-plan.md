# Hub plan

Status: design proposal, not started. Written 14 Dec 2026 from an architecture audit and an interview with the user. Each decision below is the user's, unless it is marked as a recommendation.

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

Rule: the hub runs no coding agents, builds or tests, except agents relayed to it in an emergency (section 5). If the hub starts heavy work, it stops being lightweight. The server alone uses little memory and CPU, so a home Mac is enough.

## 3. Decisions

| Topic | Decision |
|---|---|
| Why a hub | Work state survives the laptop being offline, one view of all machines, check in from anywhere, access to bigger machines |
| Hub hardware | Home Mac, always on. FileVault on, sleep off |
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
| Notifications | Not decided. Recommendation: start with three events (cluster job ends, agent needs approval, message for the user) and adjust after one week |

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

### 5.3 Ownership

One machine owns a worktree at a time. When a worktree is relayed, the registry records the hub as its owner, and the laptop copy is read-only until it is relayed back. This prevents edits on both machines.

### 5.4 Idea threads in a relay

Today the registry links each agent to at most one idea (`agent_ideas`, keyed by `agent_id`). It does not limit how many agents link to one idea, and some ideas already have more than one linked agent. "One app thread per idea" is a convention, not a rule in the data.

Recommendation: an idea can have many linked threads over time and on many machines, but **at most one active thread** at a time.

- The active thread is the one that the user and the coordinator talk to about the idea. Two active threads would make different decisions on the same idea, and the coordinator would not know which one to follow.
- A relay passes the active role. The laptop thread becomes "handed off", and the new thread on the hub or the CPU server becomes active. Findings and the handoff note carry the context. Relay back passes it again.
- Messages to an idea go only to its active thread. If that thread's machine is offline, the message waits in the inbox for it. Do not send to all linked threads: copies would get different answers, and the user would see the same question twice. A sender can still name an earlier thread directly.
- Earlier threads stay linked as history, so their transcripts stay searchable from the idea.
- The machine is not the unit. One thread per idea per machine would give two parallel conversations whenever two machines are involved.
- Two lines of thought on one idea are two ideas: propose a child idea instead of a second active thread.
- Workers are not idea threads. Many workers can do work for one idea at the same time through the coordinator.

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
5. **Laptop reports to the hub.** A small node process on the laptop runs the readers, sends status and messages to the hub, runs wakes and Open locally, and buffers while offline. Needs gaps 2, 4 and 6 fixed. Gap 2 needs the user's approval for the migration.
6. **Relay.** Git snapshot relay (section 5), worktree ownership and the active idea thread. Build this after phases 1 to 3 are in use, because "close the lid" plus starting long runs on the CPU server may cover most cases.
7. **Remote herdr.** Machine-aware dispatch for the CPU server and the hub (gap 3). Start with the [read-only destination check](hub-dispatch.md).

## 9. Open questions

1. Which notifications to send (start with three, see section 3).
2. Is the hub a desktop Mac or a laptop? A laptop needs settings to stay awake with the lid closed.
3. Does Codex remote control reach Codex sessions in herdr panes?
4. Should the coordinator move to the hub, so that it can react while the laptop is offline? Recommendation: yes, after phase 5.
5. One active thread per idea (section 5.4): the user has not decided this yet.
6. A "Relay to hub" button, or is "close the lid" plus starting long runs on the CPU server enough? Decide after using phases 1 to 3.

## 10. Non-goals

- The hub does not run coding agents, builds or tests (except relayed agents).
- No folder mirroring of git repos. No sync of agent chat history.
- No offline copy of the page or registry on the laptop.
- No agents on cluster login nodes.
- No change to laptop access (GitHub, SSH) in this plan.
