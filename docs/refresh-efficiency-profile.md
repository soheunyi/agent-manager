# Refresh Efficiency Baseline Profile

Measured on `origin/main` (`14e2497`) without modifying or restarting the live server (`PID 34754`, uptime `15:25`, CPU time `1:13.01` = ~7.9% of one core).

## Live SSE Capture (30 s, `GET /api/events?triageDelta=1`)

Command:

```sh
curl --noproxy localhost -sS -N --max-time 30 "$AM/api/events?triageDelta=1" -H "$AM_AUTH" -o sse.txt
node scripts/profile-refresh.ts sse sse.txt
```

Results (148 agents):

- Total frames: 2 (1 initial + 1 steady-state)
- Total bytes: 1,246,792 B
- Initial frame: 623,396 B
- Steady-state bytes: 623,396 B across 1 frame (`[triageFull]`)
- Changed fields in frame #1 (4 total): `generatedAt`, `agents[agy-app:3e281e41-421f-4825-8aec-76ba24a57c33].lastActivityAt`, `triage.lastIndexedAt`, `triage.byAgentKey.agy-app:3e281e41-421f-4825-8aec-76ba24a57c33.freshnessAt`

Reference baseline from the 17 Dec Architecture Audit run (server at `b0b70c3`, 201 agents): 9 frames, 4,097,339 bytes in 30 s (142 KB with triage omitted, 655 KB with triage included), 3 to 15 changed fields per frame, ~9% of one CPU core (45 s CPU in 526 s uptime).

## 1-Minute `refresh()` Component Profile (Isolated Temp DB Copy)

Command:

```sh
node scripts/profile-refresh.ts refresh --duration 60 --interval 5
```

Results (12 ticks over 55.5 s, 148 agents, total CPU = 1,619.3 ms = 2.92% of 1 core; wire sizes: full 708,378 B, slim 620,370 B, triageOmitted 135,925 B):

| Phase | Calls | CPU ms | Avg CPU (ms) | Wall ms | Avg Wall (ms) | Max CPU (ms) |
|---|---:|---:|---:|---:|---:|---:|
| `reader.claude-app` | 12 | 478.7 | 39.89 | 447.5 | 37.29 | 47.6 |
| `build.triageSnapshot` | 12 | 461.0 | 38.41 | 420.4 | 35.03 | 48.4 |
| `build.registryReconcileAndQueries` | 12 | 181.5 | 15.13 | 174.8 | 14.57 | 24.8 |
| `reader.usageLocal` | 12 | 138.6 | 11.55 | 112.9 | 9.41 | 29.5 |
| `reader.herdrTabsAndSpaces` | 12 | 96.0 | 8.00 | 1733.2 | 144.43 | 16.7 |
| `reader.codex-app` | 12 | 82.1 | 6.84 | 78.5 | 6.54 | 8.2 |
| `serialize.wireFrames` | 12 | 65.0 | 5.41 | 64.0 | 5.33 | 7.7 |
| `serialize.broadcastSignature` | 12 | 34.3 | 2.86 | 32.3 | 2.69 | 5.8 |
| `reader.claude-subagent` | 12 | 28.5 | 2.37 | 24.4 | 2.04 | 3.6 |
| `reader.herdr` | 12 | 20.6 | 1.72 | 1197.2 | 99.77 | 9.4 |
| `reader.agy-app` | 12 | 14.6 | 1.21 | 13.7 | 1.14 | 2.2 |
| `registry.threadExternalIds` | 12 | 6.2 | 0.52 | 5.5 | 0.46 | 0.9 |

## Key Findings

1. **Unchanged source re-reads account for 45.9% of measured refresh CPU** (`claude-app` 478.7 ms + `usageLocal` 138.6 ms + `codex-app` 82.1 ms + `claude-subagent` 28.5 ms + `agy-app` 14.6 ms = 742.5 ms / 1,619.3 ms).
2. **Full-frame SSE resends dominate wire bytes**: a 4-field change (including a single `freshnessAt` tick) forces a full 623 KB frame even under `triageDelta=1`, and even a `triageOmitted` frame is still 136 KB.
3. **`build.triageSnapshot` is the second largest CPU consumer** (461.0 ms, 28.5% of refresh CPU).
