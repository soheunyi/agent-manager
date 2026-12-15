# Architecture

The interactive version of this overview is [docs/architecture.html](architecture.html). On GitHub Pages it is at <https://soheunyi.github.io/agent-manager/architecture.html>. It has a system diagram with one button per data flow, a code map, the storage tables, the identity rules and the known weak spots.

The page describes `main` with the advisory board removed (existing `registry.db` files preserve legacy board tables untouched). Update it in the same pull request as a change to the architecture.

## Summary

- **One process.** `node server/main.ts` binds to `127.0.0.1:7777`. It serves the page, the JSON API and one server-sent event stream (`/api/events`).
- **One record.** herdr and the desktop apps (Claude, Codex, Antigravity) store no workstreams, ideas, places or messages. The registry (`~/.config/agent-manager/registry.db`, 23 tables) is the only record. `transcripts.db` is a disposable search cache.
- **Refresh loop.** `refresh()` runs every 5 s and 250 ms after a herdr change event. `collect()` in `server/snapshot.ts` runs one reader per source. A failed reader becomes a health chip. `registry.reconcile()` gives each agent a stable manager ID. The page gets a new snapshot only when its content changes (`server/snapshotWire.ts`).
- **Work flows one way.** A chat prompts its coordinator directly through herdr. The coordinator starts workers with `op:"dispatch"` (`server/dispatch/`): reuse an idle worker, restart its session, open a pane or queue. The limit is 6 workers per workstream. `server/workerReadiness.ts` checks an idle pane before reuse.
- **The server closes the loops.** `server/health.ts` types worker status notices into the coordinator pane. Replies to desktop chats wait in an inbox and arrive through prompt hooks and wake notices.

## Where to look

| Area | Files |
| --- | --- |
| Refresh, routes, registry | `server/main.ts`, `server/registry.ts`, `server/snapshot.ts`, `server/snapshotWire.ts`, `server/herdr.ts` |
| Workers and health | `server/dispatch/`, `server/workerReadiness.ts`, `server/health.ts`, `server/usage.ts` |
| Messaging | `server/actions.ts`, `server/routerActions.ts`, `server/codexThreads.ts`, `scripts/inbox-hook.ts` |
| App readers | `server/sources/` |
| Page | `web/src/` (React 19, Vite) |

For commands and rules, see [AGENT_README.md](../AGENT_README.md). For the design history and milestones, see [PLAN.md](../PLAN.md).
