// M2a PR #42 service-level cache-lock recovery regression:
// Verifies that when transcripts.db is temporarily locked (SQLITE_BUSY):
// 1. Startup/control operations against registry.db remain usable without crashing.
// 2. TranscriptIndexer clears `running` and `indexing` on init failure so subsequent scheduler ticks retry.
// 3. After releasing the exclusive lock, a subsequent scheduler tick automatically recovers and indexes
//    new replies without manual restart, preserving the healthy cache inode and exact unread counts.
// 4. Transcript HTTP routes surface recoverable 503 while locked and return 200 immediately after unlock.

import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Registry } from "../server/registry.ts";
import { TranscriptIndexer } from "../server/transcriptIndexer.ts";
import { handleTranscriptRoute } from "../server/transcriptRoutes.ts";

const tmpDirs: string[] = [];
function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-m2a-svc-lock-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup race.
    }
  }
});

function codexMeta(id: string): string {
  return JSON.stringify({ type: "session_meta", timestamp: "2026-12-05T10:00:00Z", payload: { id, cwd: "/tmp/proj" } });
}

function codexItem(id: string, kind: "userMessage" | "agentMessage", text: string, ts: string): string {
  return JSON.stringify({
    type: "event_msg",
    timestamp: ts,
    payload: {
      type: "item_completed",
      item: { id, type: kind, content: [{ type: "text", text }] },
    },
  });
}

describe("M2a service-level cache-lock startup & automatic scheduler retry", () => {
  it("stays usable while transcripts.db is locked, clears scan flags on failure, returns 503 on transcript routes, and auto-recovers on next scheduler tick after unlock", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const dir = makeTmpDir();
    const regFile = path.join(dir, "registry.db");
    const cacheFile = path.join(dir, "transcripts.db");
    const codexDir = path.join(dir, "codex");
    const claudeDir = path.join(dir, "claude");
    const leaf = path.join(codexDir, "2026", "12", "05");
    fs.mkdirSync(leaf, { recursive: true });
    fs.mkdirSync(claudeDir, { recursive: true });

    const file = path.join(leaf, "sched-recover.jsonl");
    fs.writeFileSync(
      file,
      [codexMeta("sched-s"), codexItem("m-0", "agentMessage", "Initial seeded reply", "2026-12-05T10:00:00Z")].join("\n") + "\n",
    );

    // Seed initial healthy transcripts.db & durable cursor, then close.
    const regSeed = new Registry(regFile);
    const idxSeed = new TranscriptIndexer(regSeed.transcripts, { codexDir, claudeDir });
    await idxSeed.scanOnce();
    regSeed.close();

    const healthyInode = fs.statSync(cacheFile, { bigint: true }).ino;

    // Append 2 unread replies while cache is closed, then take an EXCLUSIVE lock on transcripts.db!
    fs.appendFileSync(
      file,
      [
        codexItem("m-1", "agentMessage", "Auto-recovered reply 1", "2026-12-05T10:05:00Z"),
        codexItem("m-2", "agentMessage", "Auto-recovered reply 2", "2026-12-05T10:10:00Z"),
      ].join("\n") + "\n",
    );

    const locker = new DatabaseSync(cacheFile);
    locker.exec("pragma locking_mode = exclusive; begin exclusive; delete from transcript_files where 1 = 0;");

    // Open service-style Registry + TranscriptIndexer + HTTP route while transcripts.db is locked!
    const reg = new Registry(regFile, { busyTimeoutMs: 25 });
    // Startup check catches lock without killing the control server:
    expect(() => reg.transcripts.ensureMigrated()).toThrow(/locked|busy/i);
    // Core registry.db operations stay 100% usable while cache is locked:
    const ws = reg.createWorkstream("Control Server Still Usable", null);
    expect(reg.getWorkstream(ws.id)?.name).toBe("Control Server Still Usable");

    let updatesFired = 0;
    const indexer = new TranscriptIndexer(reg.transcripts, { codexDir, claudeDir });

    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const handled = await handleTranscriptRoute(
        {
          store: reg.transcripts,
          indexer,
          getAgents: () => [],
          refresh: async () => {},
          sendJson: (r, status, body) => {
            r.writeHead(status, { "content-type": "application/json" });
            r.end(JSON.stringify(body));
          },
          readJson: async (r) => {
            const chunks: Buffer[] = [];
            for await (const c of r) chunks.push(c as Buffer);
            return JSON.parse(Buffer.concat(chunks).toString("utf8"));
          },
        },
        req,
        res,
        url,
        req.method ?? "GET",
      );
      if (!handled) {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    try {
      // Start real scheduler ticks (30ms interval, 10ms initial delay) while cache is locked!
      indexer.start(30, () => {
        updatesFired++;
      }, 10);

      // Let multiple locked ticks fire and fail safely.
      await new Promise((r) => setTimeout(r, 140));
      expect(errSpy).toHaveBeenCalled();
      expect(reg.transcripts.getCacheRecreatedCount()).toBe(0);
      expect(fs.statSync(cacheFile, { bigint: true }).ino).toBe(healthyInode);
      // Scan flags must NOT be wedged true after failed ticks!
      expect(reg.transcripts.getIndexerStatus().indexing).toBe(false);

      // Transcript HTTP route surfaces recoverable 503 while locked.
      const lockedRes = await fetch(`${base}/api/triage`);
      expect(lockedRes.status).toBe(503);

      // Release exclusive lock -> NO manual restart! Subsequent scheduler tick MUST auto-recover & index!
      locker.exec("rollback");
      locker.close();

      // Poll until scheduler auto-recovers (within 1500ms).
      const deadline = Date.now() + 1500;
      while (updatesFired === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }

      expect(updatesFired).toBeGreaterThanOrEqual(1);
      expect(reg.transcripts.getCacheRecreatedCount()).toBe(0);
      expect(fs.statSync(cacheFile, { bigint: true }).ino).toBe(healthyInode);

      // HTTP route returns 200 with exact unread count (2) and newly indexed searchable text!
      const okRes = await fetch(`${base}/api/triage`);
      expect(okRes.status).toBe(200);
      const triage = (await okRes.json()) as { bySessionId: Record<string, { unreadCount: number }> };
      expect(triage.bySessionId["codex:sched-s"]?.unreadCount).toBe(2);

      const searchRes = await fetch(`${base}/api/search?q=Auto-recovered`);
      expect(searchRes.status).toBe(200);
      const searchJson = (await searchRes.json()) as { hits: unknown[] };
      expect(searchJson.hits).toHaveLength(2);
    } finally {
      indexer.stop();
      server.close();
      reg.close();
    }
  });
});
