# Local Codex quota report

Run from the repository root with Node 24 or newer.

```sh
node server/codexWorkerAccounts/accounts.ts
node server/codexWorkerAccounts/accounts.ts --second
node server/codexWorkerAccounts/accounts.ts --second --probe-missing
```

The first command reads the primary home's local session history. The second also reads `~/.codex-second`. Each account has a separate reading. Both use the provider name `codex`. The window names inside a reading describe quota windows for that account.

A measured result includes the source, timestamp, windows and percentage remaining in the tightest live window. A missing home, a second path pointing to the primary home, a reading older than two hours or an unknown reading provides no usable capacity. Local readings do not verify current sign-in.

Only `--probe-missing` allows a private CLI app-server to check an existing home that lacks a fresh valid reading. It requests limits only after confirming a ChatGPT login. A signed-out account returns `signed-out`. An unavailable or inconclusive check returns `unknown`. Concurrent checks share one attempt per account per inventory instance. A later local session can provide fresh evidence. Running the command again creates a new inventory.

The report omits identity, credentials, home paths and raw diagnostics. It does not start a model turn, route workers, change the desktop quota display or enable a second account in the running service.

## Fresh local background workers

An isolated local host can pass `freshCodexQuota()` as the fifth argument to `IdeaScheduler` and use `registry.codexWorkerAccount(agent, session)` for the pool authority's account lookup. Construct the quota reader once for that host. It renews expired probes and retries failed probes on the next decision. Without a local project directory, explicit Codex jobs wait and other jobs can use available providers without probing Codex. The ordinary four-argument scheduler retains its primary-only check. Only an active [local trial](local-idea-trial.md#optional-background-codex-workers) with `AM_CODEX_SECOND_WORKERS=1` enables fresh Codex background jobs. Reviews exclude Codex. A continuation is pinned to its original account.

Only a fresh local job can select the second home. Dispatch compares the two readings independently with the existing usage score and floor, breaking ties by load and then preferring primary. A queued job gets a new decision when capacity becomes available. Both accounts consume the same pool slots. Neither the provider name nor the chat and coordinator launch paths change.

Before sending a brief, the host creates an empty named thread under the selected home and opens that exact ID in a new shell with the same `CODEX_HOME`. The registry stores only the verified worker ID, session ID and account key. Local admission records the assignment and rechecks it before input. A missing or conflicting identity cannot authorize a prompt. Existing registry rows receive no default account.

After capture, a secondary worker exits to its shell. Its slot stays occupied until Herdr confirms the pane is gone or shows an idle shell without an agent. The server closes only its own unfocused bare shell for that job after confirming exit and rechecking pane and terminal identity. Any remaining shell is excluded from ordinary worker reuse. An unsuccessful exit requires reconciliation. For an explicit [same-task follow-up](local-idea-trial.md#optional-background-codex-workers), the same Idea can reopen the recorded secondary session in a new shell. The server verifies sign-in, requests current limits and reads that exact thread from the secondary home. It checks the native session again before sending input. A missing or conflicting record ends the request without switching accounts or providers.
