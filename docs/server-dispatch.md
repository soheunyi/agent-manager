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
