// Agent manager backend: collects snapshots, serves the web UI, streams updates with SSE.
// Binds to 127.0.0.1 only. All /api routes need the access token.

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Snapshot } from "../shared/types.ts";
import { HerdrWatcher, listAgents } from "./herdr.ts";
import { collect, herdrAgentToView } from "./snapshot.ts";
import { readClaudeAppSessions } from "./sources/claudeApp.ts";
import { readCodexAppThreads } from "./sources/codexApp.ts";
import { readAgyAppConversations } from "./sources/agyApp.ts";
import { loadOrCreateToken, tokenFromRequest, tokenMatches } from "./auth.ts";

const HOST = "127.0.0.1";
const PORT = Number(process.env.AM_PORT ?? 7777);
/** App sessions older than this are hidden. */
const MAX_AGE_MS = Number(process.env.AM_MAX_AGE_HOURS ?? 24) * 3600 * 1000;
const POLL_MS = 5000;
const DEBOUNCE_MS = 250;

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WEB_DIR = path.join(ROOT, "dist", "web");

const token = loadOrCreateToken();
const watcher = new HerdrWatcher();

let snapshot: Snapshot = { generatedAt: Date.now(), agents: [], health: [] };
let snapshotBody = "";
const clients = new Set<http.ServerResponse>();

async function refresh(): Promise<void> {
  const now = Date.now();
  const next = await collect(
    {
      herdr: async () => {
        const agents = await listAgents();
        watcher.setPanes(agents.map((a) => a.pane_id));
        return agents.map(herdrAgentToView);
      },
      "claude-app": () => readClaudeAppSessions(now, MAX_AGE_MS),
      "codex-app": () => readCodexAppThreads(now, MAX_AGE_MS),
      "agy-app": () => readAgyAppConversations(now, MAX_AGE_MS),
    },
    now,
  );
  // Compare without the timestamp, so clients only get real changes.
  const body = JSON.stringify({ agents: next.agents, health: next.health });
  snapshot = next;
  if (body === snapshotBody) return;
  snapshotBody = body;
  const event = `data: ${JSON.stringify(next)}\n\n`;
  for (const res of clients) res.write(event);
}

let pending: NodeJS.Timeout | null = null;
function scheduleRefresh(): void {
  if (pending) return;
  pending = setTimeout(() => {
    pending = null;
    refresh().catch((err) => console.error("refresh failed:", err));
  }, DEBOUNCE_MS);
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json",
};

function serveStatic(url: URL, res: http.ServerResponse): void {
  const rel = url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname.slice(1));
  const file = path.resolve(WEB_DIR, rel);
  // Block path traversal out of the web directory.
  if (!file.startsWith(WEB_DIR + path.sep)) {
    res.writeHead(403).end();
    return;
  }
  fs.readFile(file, (err, data) => {
    if (err) {
      const hint = rel === "index.html" ? "UI not built. Run: npm run build\n" : "not found\n";
      res.writeHead(404, { "content-type": "text/plain" }).end(hint);
      return;
    }
    res.writeHead(200, { "content-type": MIME[path.extname(file)] ?? "application/octet-stream" }).end(data);
  });
}

const ALLOWED_HOSTS = new Set([`${HOST}:${PORT}`, `localhost:${PORT}`]);

const server = http.createServer((req, res) => {
  // Reject other Host headers, to block DNS-rebinding pages from reaching the API.
  if (!req.headers.host || !ALLOWED_HOSTS.has(req.headers.host)) {
    res.writeHead(421).end();
    return;
  }
  const url = new URL(req.url ?? "/", `http://${req.headers.host}`);

  if (!url.pathname.startsWith("/api/")) {
    serveStatic(url, res);
    return;
  }
  if (!tokenMatches(token, tokenFromRequest(req.headers.authorization, url))) {
    res.writeHead(401, { "content-type": "application/json" }).end('{"error":"unauthorized"}');
    return;
  }
  if (url.pathname === "/api/snapshot") {
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(snapshot));
    return;
  }
  if (url.pathname === "/api/events") {
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-store",
      connection: "keep-alive",
    });
    res.write(`data: ${JSON.stringify(snapshot)}\n\n`);
    clients.add(res);
    req.on("close", () => clients.delete(res));
    return;
  }
  res.writeHead(404).end();
});

watcher.on("change", scheduleRefresh);
watcher.on("error", (err: Error) => console.error("herdr watcher:", err.message));

await refresh();
watcher.start();
setInterval(scheduleRefresh, POLL_MS);
// Keep SSE connections open through idle proxies and browsers.
setInterval(() => {
  for (const res of clients) res.write(": ping\n\n");
}, 25_000);

server.listen(PORT, HOST, () => {
  console.log(`agent-manager on http://${HOST}:${PORT}/?token=${token}`);
  for (const h of snapshot.health) {
    console.log(`  ${h.source}: ${h.ok ? `${h.count} agents` : `error: ${h.error}`}`);
  }
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    watcher.stop();
    server.close();
    process.exit(0);
  });
}
