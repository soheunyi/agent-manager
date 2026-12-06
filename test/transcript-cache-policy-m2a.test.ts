// M2a approved storage policy regressions:
// (a) Separate private mode-0600 transcripts.db next to registry.db; automatic recovery on missing/corrupt cache without resetting registry.db.
// (b) Durable human_read_cursors in registry.db survive cache loss, corruption, rebuild, retention trim, and cap eviction (including unread sessions).
// (c) Message-age 30-day text retention (configurable) for mixed-age/resumed files while preserving older session metadata.
// (d) Cache size cap (default 200 MB, configurable): oldest message text evicted first, FTS reclaimed, VACUUM shrinks file on disk while keeping metadata + cursors.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Registry } from "../server/registry.ts";
import { TranscriptIndexer } from "../server/transcriptIndexer.ts";
import { DEFAULT_MAX_CACHE_BYTES, DEFAULT_RETENTION_DAYS } from "../server/transcriptStore.ts";

const tmpDirs: string[] = [];
function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-m2a-policy-"));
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

describe("M2a separate transcripts.db storage policy", () => {
  it("stores cache in a separate mode-0600 transcripts.db, keeps human_read_cursors in registry.db, and auto-rebuilds on missing or corrupt cache", async () => {
    const dir = makeTmpDir();
    const regFile = path.join(dir, "registry.db");
    const cacheFile = path.join(dir, "transcripts.db");
    const codexDir = path.join(dir, "codex");
    const claudeDir = path.join(dir, "claude");
    const leaf = path.join(codexDir, "2026", "12", "05");
    fs.mkdirSync(leaf, { recursive: true });
    fs.mkdirSync(claudeDir, { recursive: true });

    const reg = new Registry(regFile);
    expect(reg.transcripts.getCacheFilePath()).toBe(cacheFile);
    expect(reg.transcripts.getRetentionDays()).toBe(DEFAULT_RETENTION_DAYS);
    expect(reg.transcripts.getMaxCacheBytes()).toBe(DEFAULT_MAX_CACHE_BYTES);

    const ws = reg.createWorkstream("Survives Cache Loss", null);
    const idea = reg.addIdea(ws.id, "Durable Idea", "", "user", false);

    // Seed initial file, then add an unread post-seed session.
    fs.writeFileSync(
      path.join(leaf, "01-seed.jsonl"),
      [codexMeta("seed-1"), codexItem("s-1", "agentMessage", "Seeded reply", "2026-12-05T09:00:00Z")].join("\n") + "\n",
    );
    const indexer = new TranscriptIndexer(reg.transcripts, { codexDir, claudeDir });
    await indexer.scanOnce();

    const unreadFile = path.join(leaf, "02-unread.jsonl");
    fs.writeFileSync(
      unreadFile,
      [
        codexMeta("unread-s"),
        codexItem("u-1", "agentMessage", "First unread (will be marked read)", "2026-12-05T10:00:01Z"),
        codexItem("u-2", "agentMessage", "Second unread (stays unread)", "2026-12-05T10:00:02Z"),
      ].join("\n") + "\n",
    );
    await indexer.scanOnce();

    // Mark only u-1 read -> u-2 stays unread!
    const h0 = reg.transcripts.getHistory("codex:unread-s");
    reg.transcripts.markRead([
      { sessionId: "codex:unread-s", displayedHighWaterSeq: h0.messages[0]!.seq, displayedHighWaterUid: "id:u-1", markSeenNew: true },
    ]);
    expect(reg.transcripts.triageSnapshot([]).bySessionId["codex:unread-s"]?.unreadCount).toBe(1);

    // Verify transcripts.db exists with mode 0600, and registry.db holds human_read_cursors ONLY (no transcript_messages!).
    expect(fs.existsSync(cacheFile)).toBe(true);
    expect(fs.statSync(cacheFile).mode & 0o777).toBe(0o600);
    const regTables = (
      reg.getDatabase().prepare("select name from sqlite_master where type = 'table'").all() as { name: string }[]
    ).map((r) => r.name);
    expect(regTables).toContain("human_read_cursors");
    expect(regTables).not.toContain("transcript_messages");
    expect(regTables).not.toContain("transcript_files");
    reg.close();

    // 1. Delete transcripts.db completely -> reopen Registry -> auto-recreates cache, rebuilds, preserves registry + unread boundary!
    for (const p of [cacheFile, `${cacheFile}-wal`, `${cacheFile}-shm`]) {
      try { fs.unlinkSync(p); } catch { /* ignore */ }
    }
    const reg2 = new Registry(regFile);
    const indexer2 = new TranscriptIndexer(reg2.transcripts, { codexDir, claudeDir });
    await indexer2.scanOnce();
    expect(reg2.getWorkstream(ws.id)?.name).toBe("Survives Cache Loss");
    expect(reg2.getIdea(idea.id)?.name).toBe("Durable Idea");
    expect(reg2.transcripts.triageSnapshot([]).bySessionId["codex:unread-s"]?.unreadCount).toBe(1);
    expect(reg2.transcripts.searchMessages("Second unread", []).hits).toHaveLength(1);
    reg2.close();

    // 2. Corrupt transcripts.db with garbage bytes -> reopen Registry -> auto-recreates cleanly without resetting registry.db!
    for (const p of [`${cacheFile}-wal`, `${cacheFile}-shm`]) {
      try { fs.unlinkSync(p); } catch { /* ignore */ }
    }
    fs.writeFileSync(cacheFile, "NOT A VALID SQLITE DATABASE CORRUPTED BYTES!!!");
    const reg3 = new Registry(regFile);
    const indexer3 = new TranscriptIndexer(reg3.transcripts, { codexDir, claudeDir });
    await indexer3.scanOnce();
    expect(reg3.transcripts.getCacheRecreatedCount()).toBeGreaterThanOrEqual(1);
    expect(fs.statSync(cacheFile).mode & 0o777).toBe(0o600);
    expect(reg3.getWorkstream(ws.id)?.name).toBe("Survives Cache Loss");
    expect(reg3.transcripts.triageSnapshot([]).bySessionId["codex:unread-s"]?.unreadCount).toBe(1);
    expect(reg3.transcripts.searchMessages("Second unread", []).hits).toHaveLength(1);
    reg3.close();
  });

  it("enforces configurable cache size cap by evicting oldest message text first, reclaiming FTS, shrinking on disk, and retaining metadata + unread cursors", async () => {
    const dir = makeTmpDir();
    const regFile = path.join(dir, "registry.db");
    const codexDir = path.join(dir, "codex");
    const claudeDir = path.join(dir, "claude");
    const leaf = path.join(codexDir, "2026", "12", "05");
    fs.mkdirSync(leaf, { recursive: true });
    fs.mkdirSync(claudeDir, { recursive: true });

    const now = Date.UTC(2026, 11, 5, 18, 0, 0);

    // Seed file first so next file is post-seed (unread!).
    fs.writeFileSync(
      path.join(leaf, "00-seed.jsonl"),
      [codexMeta("seed-cap"), codexItem("sc-0", "agentMessage", "Seeded", "2026-12-05T08:00:00Z")].join("\n") + "\n",
    );

    // First run with NO size cap to measure natural size, then tighten cap to force eviction + VACUUM!
    const reg = new Registry(regFile, { retentionDays: 30, maxCacheBytes: 180 * 1024 });
    const indexer = new TranscriptIndexer(reg.transcripts, { codexDir, claudeDir, now: () => now });
    await indexer.scanOnce();

    // Write 40 hefty messages (~8 KB each -> >320 KB raw, well above 180 KB cap!) with distinct oldest vs newest tokens.
    const bigLines: string[] = [codexMeta("cap-sess")];
    for (let i = 1; i <= 40; i++) {
      const ts = new Date(now - (41 - i) * 60_000).toISOString();
      const filler = `msg_${String(i).padStart(2, "0")}_token_${i} `.repeat(320);
      bigLines.push(codexItem(`cap-${i}`, "agentMessage", `${i === 1 ? "OLDEST_EVICT_TARGET" : i === 40 ? "NEWEST_KEEP_TARGET" : "MIDDLE_ITEM"} ${filler}`, ts));
    }
    fs.writeFileSync(path.join(leaf, "01-cap.jsonl"), bigLines.join("\n") + "\n");

    const report = await indexer.scanOnce();
    expect(report.maintenance?.evictedByCap).toBeGreaterThan(0);
    expect(report.maintenance?.vacuumed).toBe(true);

    // Disk size after eviction + VACUUM is strictly <= configured cap!
    const finalSize = reg.transcripts.measureCacheBytes();
    expect(finalSize.totalBytes).toBeLessThanOrEqual(180 * 1024);

    // Oldest message text evicted & reclaimed from FTS5, while newest message survives and stays searchable!
    expect(reg.transcripts.searchMessages("OLDEST_EVICT_TARGET", []).hits).toHaveLength(0);
    expect(reg.transcripts.searchMessages("NEWEST_KEEP_TARGET", []).hits).toHaveLength(1);

    // Session metadata & durable unread state survive cap eviction intact!
    const hist = reg.transcripts.getHistory("codex:cap-sess");
    expect(hist.sessionMeta?.totalMessages).toBe(40);
    expect(hist.sessionMeta?.retainedMessages).toBeLessThan(40);
    expect(hist.sessionMeta?.retainedMessages).toBeGreaterThan(0);
    expect(reg.transcripts.triageSnapshot([]).bySessionId["codex:cap-sess"]?.state).toBe("unread");
    reg.close();
  });

  it("prunes aged-out message text on retention roll-forward while retaining session metadata and durable read state", async () => {
    const dir = makeTmpDir();
    const regFile = path.join(dir, "registry.db");
    const codexDir = path.join(dir, "codex");
    const claudeDir = path.join(dir, "claude");
    const leaf = path.join(codexDir, "2026", "12", "05");
    fs.mkdirSync(leaf, { recursive: true });
    fs.mkdirSync(claudeDir, { recursive: true });

    let fakeNow = Date.UTC(2026, 11, 5, 18, 0, 0);
    const reg = new Registry(regFile, { retentionDays: 30 });
    const indexer = new TranscriptIndexer(reg.transcripts, { codexDir, claudeDir, now: () => fakeNow });

    fs.writeFileSync(
      path.join(leaf, "00-seed.jsonl"),
      [codexMeta("seed-ret"), codexItem("sr-0", "agentMessage", "Seed", "2026-12-05T08:00:00Z")].join("\n") + "\n",
    );
    await indexer.scanOnce();

    fs.writeFileSync(
      path.join(leaf, "01-age.jsonl"),
      [codexMeta("age-sess"), codexItem("ag-1", "agentMessage", "EXPIRING_UNREAD_TEXT", "2026-12-05T10:00:00Z")].join("\n") + "\n",
    );
    await indexer.scanOnce();
    expect(reg.transcripts.searchMessages("EXPIRING_UNREAD_TEXT", []).hits).toHaveLength(1);
    expect(reg.transcripts.triageSnapshot([]).bySessionId["codex:age-sess"]?.state).toBe("unread");

    // Advance clock by 35 days -> message text ages out past 30-day retention, FTS no longer matches it,
    // yet session metadata AND unread state remain intact!
    fakeNow += 35 * 24 * 60 * 60 * 1000;
    const maintenance = reg.transcripts.enforceRetentionAndCap(fakeNow);
    expect(maintenance.prunedByAge).toBeGreaterThanOrEqual(1);
    expect(reg.transcripts.searchMessages("EXPIRING_UNREAD_TEXT", []).hits).toHaveLength(0);
    const hist = reg.transcripts.getHistory("codex:age-sess");
    expect(hist.messages).toHaveLength(0);
    expect(hist.sessionMeta?.totalMessages).toBe(1);
    expect(hist.sessionMeta?.retainedMessages).toBe(0);
    expect(reg.transcripts.triageSnapshot([]).bySessionId["codex:age-sess"]?.state).toBe("unread");
    reg.close();
  });
});
