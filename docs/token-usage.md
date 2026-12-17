# Local token history

Run from the Agent Manager checkout on the server machine. The first command compares the last 24 hours with the preceding 24 hours. The second compares two seven-day windows for one workstream and emits JSON.

```sh
node scripts/token-usage.ts
node scripts/token-usage.ts --workstream "Agent Manager" --hours 168 --json
```

Add `--until 2026-12-17T15:15:00Z` to fix the end of the second window. The start is inclusive and the end is exclusive. Use a workstream ID for an exact match if names repeat. JSON includes the ID and the current workstream name.

## Reading the report

Each row groups one workstream, provider and role. Main, linked Idea chats, other workstream threads and workers are separate. Workers include reviewers. For a new worker awaiting a session ID, the recorder holds up to 256 early samples in memory for up to 30 seconds of polling. It counts them only after matching the assigned worker, pane and session. Samples beyond that limit can be missed. The role comes from the local assignment or most recent snapshot. Changing a role does not relabel previous requests.

- `requests` counts distinct recorded usage samples. Codex uses the last request and deduplicates by session and cumulative counters. Claude uses the first valid usage block per assistant message ID.
- `input` excludes cache reads and Claude cache writes. `cache_read`, `cache_write` and `output` are separate. Codex does not break out cache writes here. `excluding_cache_reads` includes ordinary input, Claude cache writes and output.
- `interrupted_runs` counts verified worker stops in the window while the last observed state was working or blocked, or after assignment before a quiet state was observed. This flags possible partial data, including runs with no sample. An idle or done worker exiting does not count as interrupted. Missing stop evidence cannot establish completion. The recorder accepts delayed samples for 30 seconds after a verified stop, only up to the exit timestamp. For offline analysis match `worker_stops` to `requests` by hashed session, workstream and the inclusive interval from `started` to `at`. The interval starts at the latest observed assignment or first observation. Reusing a session does not discard earlier requests.
- `observed_minutes` counts minute buckets with a snapshot of that group. It does not measure time working or prove full log coverage. A dash or JSON null means no measurement. A short assignment can produce usage between snapshots.
- Antigravity has no exact token feed in this index. It appears with unavailable counts. Only the configured Codex sessions directory and Claude projects directory feed the index. The default excludes the second Codex home. Native subagents, ambiguous sessions, gaps in indexing, early exits and unbound sessions can leave usage unmeasured.

These are observed tokens. They cannot establish billing, quota consumption or savings caused by a particular change. Compare similarly sized workloads and check observation coverage first.

## Storage

Recording starts with the updated server. It does not backfill earlier history. The server reuses the local transcript indexer and stores counts, timestamps, workstream IDs, provider, role and hashed deduplication keys in `~/.config/agent-manager/registry.db.usage.db` (or `$AM_REGISTRY.usage.db`). It stores no prompts, replies, session names or raw session IDs there. Rows older than 90 days are pruned daily while active. The report is local and read-only. There is no new network endpoint.

Set `AM_TOKEN_USAGE=0` before starting the server to stop new recordings. Existing rows remain. A storage failure disables the recorder until restart and logs a warning without interrupting dispatch.
