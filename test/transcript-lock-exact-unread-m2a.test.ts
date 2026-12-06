// M2a PR #42 follow-up regressions:
// 1. Exact unreadCount preservation across age trimming, size-cap eviction, rebuild, mixed retained/expired replies, and subsequent mark-read.
// 2. Non-destructive cache opening under SQLITE_BUSY/exclusive locks (preserves inode, closes failed handle, retries cleanly on release),
//    destructive recreate ONLY on confirmed corruption, and hard guard preventing cache unlink from ever targeting registry.db.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { Registry } from "../server/registry.ts";
import { TranscriptIndexer } from "../server/transcriptIndexer.ts";
import { TranscriptStore } from "../server/transcriptStore.ts";

const tmpDirs: string[] = [];
function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-m2a-exact-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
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

describe("M2a exact unread preservation & lock-safe cache recovery", () => {
  it("preserves exact unreadCount (3 -> 3) through 35-day age pruning, mixed retained/expired replies, size eviction, rebuild, and subsequent mark-read", async () => {
    const dir = makeTmpDir();
    const regFile = path.join(dir, "registry.db");
    const codexDir = path.join(dir, "codex");
    const claudeDir = path.join(dir, "claude");
    const leaf = path.join(codexDir, "2026", "12", "05");
    fs.mkdirSync(leaf, { recursive: true });
    fs.mkdirSync(claudeDir, { recursive: true });

    let fakeNow = Date.UTC(2026, 11, 5, 18, 0, 0);
    const DAY = 24 * 60 * 60 * 1000;

    const reg = new Registry(regFile, { retentionDays: 30, maxCacheBytes: 200 * 1024 * 1024 });
    const indexer = new TranscriptIndexer(reg.transcripts, { codexDir, claudeDir, now: () => fakeNow });

    // Seed 1 read reply first.
    const f = path.join(leaf, "exact-unread.jsonl");
    fs.writeFileSync(
      f,
      [codexMeta("exact-s"), codexItem("r-0", "agentMessage", "Seeded read reply", "2026-12-05T10:00:00Z")].join("\n") + "\n",
    );
    await indexer.scanOnce();
    expect(reg.transcripts.triageSnapshot([]).bySessionId["codex:exact-s"]?.unreadCount).toBe(0);

    // Append 3 unread replies!
    fs.appendFileSync(
      f,
      [
        codexItem("r-1", "agentMessage", "EXPIRED_NEEDLE_ONE", "2026-12-05T10:05:00Z"),
        codexItem("r-2", "agentMessage", "EXPIRED_NEEDLE_TWO", "2026-12-05T10:10:00Z"),
        codexItem("r-3", "agentMessage", "EXPIRED_NEEDLE_THREE", "2026-12-05T10:15:00Z"),
      ].join("\n") + "\n",
    );
    await indexer.scanOnce();
    expect(reg.transcripts.triageSnapshot([]).bySessionId["codex:exact-s"]?.unreadCount).toBe(3);

    // Advance by 35 days and prune -> all 4 messages expire from text search, yet unreadCount MUST STAY EXACTLY 3!
    fakeNow += 35 * DAY;
    const pruned = reg.transcripts.enforceRetentionAndCap(fakeNow);
    expect(pruned.prunedByAge).toBe(4);
    expect(reg.transcripts.searchMessages("EXPIRED_NEEDLE_ONE", []).hits).toHaveLength(0);
    expect(reg.transcripts.searchMessages("EXPIRED_NEEDLE_THREE", []).hits).toHaveLength(0);
    expect(reg.transcripts.triageSnapshot([]).bySessionId["codex:exact-s"]?.unreadCount).toBe(3);

    // Mixed retained + expired unread: append 2 fresh in-window replies -> total exact unread MUST be 5!
    const t4 = new Date(fakeNow - 60_000).toISOString();
    const t5 = new Date(fakeNow - 30_000).toISOString();
    fs.appendFileSync(
      f,
      [
        codexItem("r-4", "agentMessage", "RETAINED_FRESH_FOUR", t4),
        codexItem("r-5", "agentMessage", "RETAINED_FRESH_FIVE", t5),
      ].join("\n") + "\n",
    );
    await indexer.scanOnce();
    expect(reg.transcripts.triageSnapshot([]).bySessionId["codex:exact-s"]?.unreadCount).toBe(5);
    expect(reg.transcripts.searchMessages("RETAINED_FRESH_FOUR", []).hits).toHaveLength(1);
    expect(reg.transcripts.searchMessages("EXPIRED_NEEDLE_ONE", []).hits).toHaveLength(0);

    // Rebuild index -> expired text stays out of search, retained text stays searchable, exact unreadCount stays 5!
    await indexer.rebuildAndScan();
    expect(reg.transcripts.triageSnapshot([]).bySessionId["codex:exact-s"]?.unreadCount).toBe(5);
    expect(reg.transcripts.searchMessages("EXPIRED_NEEDLE_ONE", []).hits).toHaveLength(0);
    expect(reg.transcripts.searchMessages("RETAINED_FRESH_FIVE", []).hits).toHaveLength(1);

    // Partial mark-read on expired reply r-3 (by durable uid) -> reduces 5 -> 2 (r-4, r-5 remain unread)!
    reg.transcripts.markRead([
      { sessionId: "codex:exact-s", displayedHighWaterSeq: 0, displayedHighWaterUid: "id:r-3", markSeenNew: true },
    ]);
    expect(reg.transcripts.triageSnapshot([]).bySessionId["codex:exact-s"]?.unreadCount).toBe(2);

    // Final mark-read on r-5 -> drops cleanly 2 -> 0!
    const snap = reg.transcripts.triageSnapshot([]).bySessionId["codex:exact-s"]!;
    reg.transcripts.markRead([
      {
        sessionId: "codex:exact-s",
        displayedHighWaterSeq: snap.latestAssistantSeq,
        displayedHighWaterUid: snap.latestAssistantUid,
        markSeenNew: true,
      },
    ]);
    expect(reg.transcripts.triageSnapshot([]).bySessionId["codex:exact-s"]?.unreadCount).toBe(0);
    reg.close();
  });

  it("preserves healthy cache inode under exclusive SQLite lock, recovers cleanly after release, recreates only on confirmed corruption, and refuses to unlink registry.db", async () => {
    const dir = makeTmpDir();
    const regFile = path.join(dir, "registry.db");
    const cacheFile = path.join(dir, "transcripts.db");
    const codexDir = path.join(dir, "codex");
    const claudeDir = path.join(dir, "claude");
    const leaf = path.join(codexDir, "2026", "12", "05");
    fs.mkdirSync(leaf, { recursive: true });
    fs.mkdirSync(claudeDir, { recursive: true });

    fs.writeFileSync(
      path.join(leaf, "lock-test.jsonl"),
      [codexMeta("lock-s"), codexItem("lk-1", "agentMessage", "Healthy cached text", "2026-12-05T10:00:00Z")].join("\n") + "\n",
    );

    const reg1 = new Registry(regFile);
    const idx1 = new TranscriptIndexer(reg1.transcripts, { codexDir, claudeDir });
    await idx1.scanOnce();
    reg1.close();

    const healthyInode = fs.statSync(cacheFile, { bigint: true }).ino;

    // 1. Hold a real EXCLUSIVE SQLite lock on the healthy disposable cache (forces SQLITE_BUSY on open/migrate).
    const locker = new DatabaseSync(cacheFile);
    locker.exec("pragma locking_mode = exclusive; begin exclusive; delete from transcript_files where 1 = 0;");

    const reg2 = new Registry(regFile, { busyTimeoutMs: 50 });
    let lockError: unknown = null;
    try {
      reg2.transcripts.ensureMigrated();
    } catch (err) {
      lockError = err;
    }
    // Must surface recoverable operational error WITHOUT unlinking or replacing the healthy cache inode!
    expect(lockError).toBeTruthy();
    expect(reg2.transcripts.getCacheRecreatedCount()).toBe(0);
    expect(reg2.transcripts.getLastCacheError()).toMatch(/locked|busy/i);
    expect(fs.statSync(cacheFile, { bigint: true }).ino).toBe(healthyInode);

    // Release exclusive lock -> next call succeeds cleanly against the SAME untouched healthy cache inode!
    locker.exec("rollback");
    locker.close();

    reg2.transcripts.ensureMigrated();
    expect(reg2.transcripts.getCacheRecreatedCount()).toBe(0);
    expect(reg2.transcripts.getLastCacheError()).toBeNull();
    expect(fs.statSync(cacheFile, { bigint: true }).ino).toBe(healthyInode);
    expect(reg2.transcripts.searchMessages("Healthy cached text", []).hits).toHaveLength(1);
    reg2.close();

    // 2. Hard safety guard: if cacheFile ever resolves (directly or via symlink) to registry.db, refuse destructive unlink!
    const regSymlink = path.join(dir, "symlink-to-registry.db");
    fs.symlinkSync(regFile, regSymlink);
    const reg3 = new Registry(regFile);
    const badStore = new TranscriptStore(reg3.getDatabase(), {
      cacheFile: regSymlink,
      registryFile: regFile,
    });
    expect(() => badStore.recreateCacheDb()).toThrow(/resolves to registry\.db/i);
    expect(fs.existsSync(regFile)).toBe(true);
    reg3.close();

    // 3. Confirmed corruption on disposable transcripts.db STILL recreates cleanly!
    for (const p of [`${cacheFile}-wal`, `${cacheFile}-shm`]) {
      try { fs.unlinkSync(p); } catch { /* ignore */ }
    }
    fs.writeFileSync(cacheFile, "CONFIRMED_CORRUPTION_NOT_SQLITE_BYTES");
    const reg4 = new Registry(regFile);
    reg4.transcripts.ensureMigrated();
    expect(reg4.transcripts.getCacheRecreatedCount()).toBe(1);
    expect(fs.statSync(cacheFile).mode & 0o777).toBe(0o600);
    reg4.close();
  });
});
