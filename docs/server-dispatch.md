# Local dispatch upgrade

A local service owns the writer lock. Each enrolled workstream is identified by ID and project name. The server verifies the registry file identity, execution store, generation and linked Idea chat. Each verified user-linked Idea chat in an active workstream automatically receives worker access. See [workstream activation and rollback](local-idea-trial.md).

## Offline retirement

1. Obtain approval for the outage and migration. Use the previous version to finish staged or draining transitions. Record active jobs, drafts, pending questions and review claims. Reconcile all running or uncertain work and confirm old panes have stopped. Preserve unsent text. Stop the local server and review tools. Never run against a mounted or transferring profile.
2. From the new checkout run `node scripts/retire-coordinator.ts --apply` under the original account. It holds the authority lock. It rejects inconsistent pins and live registered seats. The printed private backup directory contains committed SQLite images, a SHA-256 manifest and the original registration. Review and execution files are included for the active review profile. Keep this directory private.
3. Verify the manifest and compare workstream IDs, Idea links, attempts and review history. On an interrupted authority commit, rerun the same command with the server stopped. Never clear the writer pin by hand. A profile without a dispatch pin stays unenrolled. New installations need only enrollment.
4. After separate restart approval, verify server routing, owner generations and pending results before accepting new work. If verification fails, stop and preserve both states. Restore the complete matched backup offline before admitting new work. Registry and execution authority use device and inode identity. Restore in place using SQLite backup into the original files and verify identities before starting the matching old build. Do not replace individual database files or mix generations.

## PR review

An enrolled owner sends [review-plan](../plugin/skills/agent-manager/idea.md) on the draft. The server checks the verified chat, opener, PR, current commit and stage. The first accepted choice fixes the PR's review depth (light or full) and requested worker tier (light or heavy). Provider headroom may reduce model effort. An identical request returns the same receipt. A conflicting plan or late first choice is rejected.

Existing PRs without a choice retain file-based defaults, including full review for protected changes. Each new head gets its own claim and verdict. Public evidence, holds, protected approval and integration checks are independent of the requested effort. The server rechecks the head and base before merging. Ordinary PRs do not require a Main wake.

The first review covers the entire change. A follow-up can concentrate detailed work on the delta and affected paths only after an evidenced prior review at the same depth and base, with no serious or sensitive history. The helper checks locally available Git objects, unchanged file scope and a small delta in presentation, documentation or test files. Its hint never replaces the original comparison, independent risk assessment, prior finding checks or a new verdict. Missing evidence and high risk require detailed whole review. See [review instructions](../AGENT_README.md#follow-up-reviews).

## Keep a laptop profile valid across macOS reboots

An APFS volume can receive a different device number after a restart. On a Mac with both local databases on the system data volume, opt in while the current device and inode checks still pass. After reconciling worker and review activity, stop the service and run `node scripts/pin-local-volume.ts --apply` from the updated checkout. The command takes the existing exclusive writer lock and makes a private backup under `~/.config/agent-manager/writer/backups`. It replaces only the registry and execution store file identifiers with the APFS volume UUID and each original inode. Run it again after an interrupted conversion. An unchanged profile reports `changed: false`.

Restart with `scripts/restart-server.sh`. Check local routing and health. The volume lookup must succeed at startup. A different volume, a replaced file, or an invalid legacy pin still requires offline investigation. The conversion cannot repair an already mismatched profile. Keep the matched backup for rollback to older software, which cannot read volume pins. A newly staged profile starts with device and inode pins and needs its own opt-in.
