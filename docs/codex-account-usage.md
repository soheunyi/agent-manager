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
