# Laptop research sync queue

This is an opt-in library. Nothing in Atlas opens the store, runs the watches or contacts a Hub by default. A later laptop host can use `openResearchSync` in `server/researchSync.ts` without a browser.

## Laptop responsibilities

- Use one stable private directory per laptop profile, outside the registry and the watched folders. Supply canonical paths for this directory, the home folder and each project root. The directory must already exist, belong to the current account and deny all group and other access. Only one service may open its `research-sync.db` at a time.
- Supply `bindings()` from a trusted laptop inventory. A complete result contains `{ state: "complete", sourceGeneration, projects }`. Each project supplies only `projectId` and `root`. The source generation is a positive, persistent counter that increases when this set changes. A later local index can provide its counter and its full list. If capture skipped bindings, return `{ state: "partial" }`. If no authoritative inventory is available, return `{ state: "unavailable" }`.
- Call `await sync.refresh()` at startup and after binding changes. It starts a watch for each connected project unless the user opted out. Only a complete set can remove a binding. Failed, malformed, stale or partial input pauses content delivery until a successful refresh. A missing folder in an otherwise complete set is a read problem. Keep its binding.
- Call `sync.setEnabled(projectId, false)` to disable sync, including offline. The preference and queued revocation commit together. A thrown error means the caller must report failure. Re-enabling, disconnecting or changing the root invalidates earlier work. Preferences survive disconnection. An earlier revocation stays first even after re-enabling.
- Call `await sync.wake()` after sleep and `await sync.reconnect()` when the connector returns. Reconnection cancels outstanding attempts and reads again even if nothing changed. `sync.close()` releases resources without revoking. Preserve the database across restarts. Losing or restoring it can lose opt-outs and revocations.

## Local delivery

`sync.pending()` is for local inspection. Use `await sync.drain(deliver, signal)` for delivery. A pass offers at most the first ticket of each project, in parallel across projects, and returns the number acknowledged. Run another pass for work behind a revocation. The host controls retry timing and supplies a deadline or cancellation signal for a lost reply. Revocations can drain before inventory recovery. A stored content signal waits for a fresh observation after restart.

The callback receives a local work item and an abort signal. A `change` means the laptop observed a complete source. A `partial`, `incomplete` or `read` signal tells the adapter to preserve the last complete copy and report a hold without a filename. Recovery confirms the content again, even when identical. A `revoke` retires the old binding. Only the latest observation and one outstanding revocation per project are retained.

The future projection adapter must recheck the trusted binding and source, honor cancellation before committing, and separately verify the Hub result. Local tickets, generations, timestamps and revisions stay local. Never forward a queue row, raw files or paths. Return the offered ticket only after confirmation. A missing or mismatched reply leaves work pending. A retry can repeat a delivery, and cancellation cannot recall an effect already accepted elsewhere. Remote ordering, idempotence and freshness checks belong to the pilot protocol.
