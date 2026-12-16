# Extra Codex quota for local background workers

This option is off by default. It keeps Codex as one provider. The local dispatcher compares fresh, signed-in account readings using the existing quota floor and pacing rules. It sends the best single reading to provider selection. Equal scores favor the account with fewer active and pending workers, then primary. Both accounts share the workstream limit of six workers.

The option affects only fresh local background assignments. Main, Idea chats, desktop chat creation and continuation, visible sub-chats, coordinator rotation and remote Hub routing keep their existing behavior. The workstream and review flows have no account picker. Switching accounts never makes an implementer independent.

## Prepare a test installation

1. Use the same CLI with two separate homes. Check each with `CODEX_HOME="$HOME/.codex" codex login status` and `CODEX_HOME="$HOME/.codex-second" codex login status`. Never copy credentials between homes.
2. From the installation checkout, run `AM_CODEX_SECOND_WORKERS=1 npm run skill:status`. Check both Codex entries for UserPromptSubmit and PostToolUse. The existing `~/.agents/skills/agent-manager` link provides the worker guide to both accounts. With permission to update the installation, use `AM_CODEX_SECOND_WORKERS=1 npm run skill:install`. Codex may ask the user to trust hooks. Check status again.
3. Set `AM_CODEX_SECOND_WORKERS=1` in the local service environment only after the account-binding integration and live checks have been approved. Use the repository restart procedure. Configuration changes do not affect a running service.

The dispatcher reads each home's sessions separately. For a missing or stale reading, it can ask a private CLI app-server for account status and then limits once per account per server process. A failed probe provides no capacity. A reading older than two hours is unknown. Worker quota is internal. The coordinator still sees primary quota.

Herdr sets CODEX_HOME on new worker shells. The dispatcher skips unverified idle shells. A replacement may move to another shell when the current one belongs to a different account. For fresh Codex workers, the local CLI app-server creates and names an empty worker thread in the selected home. Naming makes the session index entry available before input. The dispatcher closes that connection and starts the interactive CLI in Herdr with the exact session ID. Only the verified interactive pane receives the first brief. Failed preparations can leave an empty thread in the selected home. If identity is ambiguous or the session has not appeared, inspect the pane and reconcile its state before retrying. No automatic account switch is safe after an uncertain start.

## Local binding

The local registry stores the worker ID, verified session ID and account key in `codex_worker_accounts` before the brief. Existing workers keep their profiles. A legacy session needs a unique home and corroborating session evidence. The execution adapter owns the separate per-attempt record.

## Drain and rollback

Use `AM_CODEX_SECOND_WORKERS=drain` to stop new secondary assignments while preserving the original account for follow-ups and recovery. Let active jobs finish. Before reverting to the original single-account configuration, retire secondary worker shells and resolve outstanding follow-ups. A bare terminal can retain CODEX_HOME after its worker exits. Leave both homes and session histories intact.
