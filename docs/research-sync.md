# Laptop research sync queue

This is an opt-in library. Nothing in Atlas opens the store, runs the watches or contacts a Hub by default.

## Composition before cutover

The integration point is `startLaptopResearchSync` in `server/laptopResearchSync.ts`. Call it only after the laptop service has reserved its local profile and constructed its existing `Registry`. Pass that same object, a canonical home, a private queue directory, its independently retained pin and a local delivery callback. No startup call or transport is installed here.

On first opt-in only, call `provisionResearchQueue({ home, directory })` from `server/researchQueue.ts`. It requires a new database and returns `storePin`. Save that pin with the trusted profile outside the queue. On every later start, supply the original pin. Never provision in response to an open failure. The host is responsible for storing the pin and handling explicit recovery.

```ts
const host = await startLaptopResearchSync(enabled
  ? { enabled: true, registry, home, directory, storePin, deliver }
  : { enabled: false });
```

The host borrows `registry.getDatabase()`. It reads the complete committed selection from `atlas_projects` and checks membership in `workstreams`. The offline index can omit unavailable folders and cannot establish disconnection. An absent selection table or an orphaned binding pauses content. Committed revocations still drain. Sleep, closure, uncommitted transactions and lost local authority prevent all delivery. Retry `host.refresh()` after recovery. A missing folder remains connected and reports an incomplete read.

The first complete inventory on each start and each changed selection advance the private queue's persisted counter. The choice timestamp helps detect a later choice of the same folder during downtime. It does not order updates. The host checks the individual committed row on each `registry.atlas.choose`, `registry.atlas.forget` and successful `registry.deleteWorkstream`. These single-project changes persist during sleep and partial inventory. A forget followed by the same path and timestamp still retires the previous binding. No other project is detached on partial evidence. For a caller-managed transaction, refresh after commit. An unverified new choice must be selected again to establish identity. An explicit refresh always reads current bindings again. An unobserved detach and reattachment with identical stored values while the host is stopped cannot be distinguished.

A committed choice pins the selected directory by device, inode and birth time. On partial startup, the host remembers each valid committed row even if another row is unusable. An unchanged row keeps its original pin, including a missing pin. The host retries failed binding events separately so another project can still withdraw. The watch, fresh capture and revalidation must agree with it. A replacement at the same path reports `incomplete` until the original returns or the user makes a new committed choice. If the initial choice cannot be pinned, reselect explicitly. Restarting or toggling sync retains the pin.

Forward laptop sleep, wake and connector recovery to `host.sleep()`, `await host.wake()` and `await host.reconnect()`. These hooks cancel stale attempts. New observations and acknowledged revocations schedule delivery locally. A lost reply can be retried on reconnect. Close the host before cutover. Closing the borrowed registry also closes the host. Closing the host alone never closes the registry. The host does not open a suspended profile or start in fallback mode.

## Laptop responsibilities

- Use one stable private directory per laptop profile, outside the registry and the watched folders. Supply canonical paths for this directory, the home folder and each project root. The directory must already exist, belong to the current account and deny all group and other access. Only one service may open its `research-sync.db` at a time.
- Supply `bindings()` from a trusted laptop inventory. A complete result contains `{ state: "complete", sourceGeneration, projects }`. Supply the same `storePin` to `openResearchSync`. Each project supplies `projectId`, `root` and, when available, its original `chosenAt`. The source generation is a positive, persistent counter that increases when this set changes. A browsing list that omits unavailable folders cannot establish removals. If capture skipped bindings, return `{ state: "partial" }`. If no authoritative inventory is available, return `{ state: "unavailable" }`.
- Call `await sync.refresh()` at startup and after binding changes. It starts a watch for each connected project unless the user opted out. Only a complete set can remove a binding. Failed, malformed, stale or partial input pauses content delivery until a successful refresh. While an asynchronous inventory is pending, the queue cancels outstanding content attempts and holds new ones. Committed revocations can still drain. A missing folder in an otherwise complete set is a read problem. Keep its binding.
- Call `sync.setEnabled(projectId, false)` to disable sync, including offline. The preference and queued revocation commit together. A thrown error means the caller must report failure. Re-enabling, disconnecting or changing the root invalidates earlier work. Preferences survive disconnection. An earlier revocation stays first even after re-enabling.
- Call `await sync.wake()` after sleep and `await sync.reconnect()` when the connector returns. Reconnection cancels outstanding attempts and reads again even if nothing changed. `sync.close()` releases resources without revoking. Preserve the database across restarts. A missing or replaced store, a different home or a changed file identity prevents reopening. Renumbering a volume may require recovery. The pin identifies the original file and instance. It cannot detect an in-place rollback of the same instance. The host must fence restores independently to preserve later opt-outs and revocations.

## Local delivery

`sync.pending()` is for local inspection. Use `await sync.drain(deliver, signal)` for delivery. A pass offers at most the first ticket of each project, in parallel across projects, and returns the number acknowledged. Run another pass for work behind a revocation. The host controls retry timing and supplies a deadline or cancellation signal for a lost reply. Revocations can drain before inventory recovery. A stored content signal waits for a fresh observation after restart.

The callback receives a local work item and an abort signal. A `change` means the laptop observed a complete source. A `partial`, `incomplete` or `read` signal tells the adapter to preserve the last complete copy and report a hold without a filename. Recovery confirms the content again, even when identical. A `revoke` retires the old binding. Only the latest observation and one outstanding revocation per project are retained.

For a change the laptop calls `deliver(work, signal, checked)` only after a fresh complete read matches the queued revision. It checks the committed selection on the borrowed registry connection, the active generation and cancellation around that read. A mismatch holds the ticket and requests a scan in the normal settle window, even if the editor restores the previous content. Revocations and problem reports never wait for this read and have no checked capture.

The local projection adapter can reuse `checked.metadata` and `checked.localText(id)` for this attempt. Do not retain or serialize the capture. It is a point-in-time read. After asynchronous preparation, call `await checked.revalidate()` and check `signal.aborted` before committing an effect. Discard stale work and return null. An edit after a check remains possible. The queue cannot recall an effect already accepted elsewhere.

Keep tickets, generations, timestamps and source revisions local. Never forward a queue row, raw files or paths. Return the offered ticket only after confirming the corresponding remote result. A missing or mismatched reply leaves work pending. Remote ordering, idempotence and freshness checks belong to the pilot protocol.
