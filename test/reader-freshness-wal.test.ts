// Tests for unchanged-source caching and SQLite WAL freshness detection across all local readers.
// Verifies that WAL-mode commits without checkpoints invalidate caches even when the main DB file's
// size and mtime stay unchanged, including WAL header salt/checkpoint resets and time-dependent status aging.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { ACTIVE_WINDOW_MS } from "../server/sources/status.ts";
import { parseWalHeader, sqliteFingerprint, sqliteFingerprintDetails } from "../server/sources/sqliteFreshness.ts";
import { readCodexAppThreads, readCodexReadReceipts } from "../server/sources/codexApp.ts";
import { readAgyAppConversations } from "../server/sources/agyApp.ts";
import { createAgyCliReader } from "../server/sources/agyCli.ts";
import { readClaudeAppSessions } from "../server/sources/claudeApp.ts";
import { readClaudeSubagents } from "../server/sources/claudeSubagents.ts";
import { readClaudeUsage, readCodexUsage, USAGE_STALE_MS } from "../server/usage.ts";
import type { AgentView } from "../shared/types.ts";

const NOW = Date.parse("2026-12-17T16:00:00Z");
const temps: string[] = [];
const writers: DatabaseSync[] = [];

afterEach(() => {
  while (writers.length > 0) {
    try {
      writers.pop()!.close();
    } catch {
      // Ignore already-closed test handles.
    }
  }
  while (temps.length > 0) {
    fs.rmSync(temps.pop()!, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

function createCodexWalDb(dir: string): { file: string; writer: DatabaseSync } {
  const file = path.join(dir, "state_5.sqlite");
  const writer = new DatabaseSync(file);
  writers.push(writer);
  writer.exec("pragma journal_mode = wal");
  writer.exec(`
    create table threads (
      id text primary key,
      cwd text not null default '',
      title text not null default '',
      name text,
      model text,
      updated_at_ms integer,
      updated_at integer not null default 0,
      agent_nickname text,
      source text,
      archived integer not null default 0,
      thread_source text not null default 'user',
      originator text not null default 'Codex Desktop'
    );
    create table thread_spawn_edges (
      parent_thread_id text not null,
      child_thread_id text not null,
      status text not null
    );
    create table thread_read_receipts (
      thread_id text primary key,
      first_unread_turn text
    );
  `);
  writer.exec("pragma wal_checkpoint(truncate)");
  writer.exec("pragma wal_autocheckpoint = 0");
  return { file, writer };
}

describe("sqliteFreshness and WAL-mode change detection", () => {
  it("detects a WAL-mode commit without checkpoint in readCodexAppThreads and readCodexReadReceipts while main file size and mtime stay unchanged", () => {
    const dir = makeTempDir("codex-wal-");
    const { file, writer } = createCodexWalDb(dir);

    writer
      .prepare("insert into threads (id, cwd, title, updated_at_ms, updated_at) values (?, ?, ?, ?, ?)")
      .run("t1", "/repo", "First thread", NOW - 60_000, Math.floor((NOW - 60_000) / 1000));
    writer.prepare("insert into thread_read_receipts (thread_id, first_unread_turn) values (?, ?)").run("t1", "turn-1");
    writer.exec("pragma wal_checkpoint(truncate)");

    // Prime caches on the checkpointed DB.
    const firstViews = readCodexAppThreads(NOW, 3600_000, file);
    expect(firstViews.map((v) => v.key)).toEqual(["codex-app:t1"]);
    expect(firstViews[0]!.app?.codexReadReceiptSeen).toBe(false);
    expect(readCodexReadReceipts(file).get("t1")).toBe(false);

    const mainBefore = fs.statSync(file);
    const fpBefore = sqliteFingerprint(file);
    expect(fpBefore).not.toBeNull();

    // Commit a new row + updated read receipt in WAL mode WITHOUT checkpointing.
    writer
      .prepare("insert into threads (id, cwd, title, updated_at_ms, updated_at) values (?, ?, ?, ?, ?)")
      .run("t2", "/repo", "WAL-only thread", NOW - 10_000, Math.floor((NOW - 10_000) / 1000));
    writer.prepare("update thread_read_receipts set first_unread_turn = null where thread_id = ?").run("t1");

    // Main file size and mtime must be unchanged; WAL must have frames.
    const mainAfter = fs.statSync(file);
    expect(mainAfter.size).toBe(mainBefore.size);
    expect(mainAfter.mtimeMs).toBe(mainBefore.mtimeMs);

    const details = sqliteFingerprintDetails(file);
    expect(details?.wal.present).toBe(true);
    expect((details?.wal.size ?? 0)).toBeGreaterThan(32);
    expect((details?.wal.header?.frameCount ?? 0)).toBeGreaterThan(0);

    const fpAfter = sqliteFingerprint(file);
    expect(fpAfter).not.toBeNull();
    expect(fpAfter).not.toBe(fpBefore);

    // Reader must invalidate its cache and return the new WAL-only row and updated receipt.
    const secondViews = readCodexAppThreads(NOW, 3600_000, file);
    expect(secondViews.map((v) => v.key)).toEqual(["codex-app:t2", "codex-app:t1"]);
    expect(secondViews.find((v) => v.key === "codex-app:t2")?.title).toBe("WAL-only thread");
    expect(secondViews.find((v) => v.key === "codex-app:t1")?.app?.codexReadReceiptSeen).toBe(true);
    expect(readCodexReadReceipts(file).get("t1")).toBe(true);
  });

  it("detects WAL header salt/checkpoint resets when a restarted WAL reuses existing file size", () => {
    const dir = makeTempDir("codex-wal-restart-");
    const { file, writer } = createCodexWalDb(dir);

    // Write several rows so the WAL grows to multiple frames.
    for (let i = 1; i <= 4; i++) {
      writer
        .prepare("insert into threads (id, cwd, title, updated_at_ms, updated_at) values (?, ?, ?, ?, ?)")
        .run(`t${i}`, "/repo", `Thread ${i}`, NOW - i * 1000, Math.floor((NOW - i * 1000) / 1000));
    }
    expect(readCodexAppThreads(NOW, 3600_000, file)).toHaveLength(4);
    const detailsBefore = sqliteFingerprintDetails(file);
    const walSizeBefore = detailsBefore!.wal.size!;
    const salt1Before = detailsBefore!.wal.header!.salt1;
    const ckptBefore = detailsBefore!.wal.header!.checkpointSeq;

    // RESTART checkpoint resets WAL to frame 0 without shrinking the -wal file, then a commit rewrites frame 0.
    writer.exec("pragma wal_checkpoint(restart)");
    writer
      .prepare("insert into threads (id, cwd, title, updated_at_ms, updated_at) values (?, ?, ?, ?, ?)")
      .run("t5", "/repo", "After WAL restart", NOW, Math.floor(NOW / 1000));

    const detailsAfter = sqliteFingerprintDetails(file);
    expect(detailsAfter!.wal.size).toBe(walSizeBefore);
    expect(
      detailsAfter!.wal.header!.salt1 !== salt1Before || detailsAfter!.wal.header!.checkpointSeq !== ckptBefore,
    ).toBe(true);

    const views = readCodexAppThreads(NOW, 3600_000, file);
    expect(views.map((v) => v.key)).toContain("codex-app:t5");
  });

  it("preserves time-dependent status aging and maxAgeMs filtering when serving cached Codex rows", () => {
    const dir = makeTempDir("codex-aging-");
    const { file, writer } = createCodexWalDb(dir);

    writer
      .prepare("insert into threads (id, cwd, title, updated_at_ms, updated_at) values (?, ?, ?, ?, ?)")
      .run("t1", "/repo", "Aging thread", NOW - 1000, Math.floor((NOW - 1000) / 1000));
    writer
      .prepare("insert into threads (id, cwd, title, updated_at_ms, updated_at) values (?, ?, ?, ?, ?)")
      .run("t-keep", "/repo", "Kept thread", NOW - 2000, Math.floor((NOW - 2000) / 1000));
    writer.exec("pragma wal_checkpoint(truncate)");

    const keep = new Set(["t-keep"]);
    const initial = readCodexAppThreads(NOW, 3600_000, file, keep);
    expect(initial.find((v) => v.key === "codex-app:t1")?.status).toBe("active");

    // Past ACTIVE_WINDOW_MS (10 min): cached row must transition active -> recent without DB mutation.
    const later = readCodexAppThreads(NOW + ACTIVE_WINDOW_MS + 5000, 3600_000, file, keep);
    expect(later.find((v) => v.key === "codex-app:t1")?.status).toBe("recent");

    // Past maxAgeMs: un-kept thread ages out while kept thread stays.
    const agedOut = readCodexAppThreads(NOW + 3600_000 + 5000, 3600_000, file, keep);
    expect(agedOut.map((v) => v.key)).toEqual(["codex-app:t-keep"]);
  });

  it("detects a WAL-mode commit without checkpoint in readAgyAppConversations while main file stays unchanged", () => {
    const dir = makeTempDir("agy-app-wal-");
    const file = path.join(dir, "conversation_summaries.db");
    const writer = new DatabaseSync(file);
    writers.push(writer);
    writer.exec("pragma journal_mode = wal");
    writer.exec(`create table conversation_summaries (conversation_id text, title text, status text, source text,
      workspace_uris text, last_modified_time text, killed integer, parent_conversation_id text, agent_name text)`);
    writer
      .prepare("insert into conversation_summaries values ('c1', 'Initial chat', 'CASCADE_RUN_STATUS_IDLE', '', '[]', ?, 0, '', '')")
      .run(new Date(NOW - 60_000).toISOString());
    writer.exec("pragma wal_checkpoint(truncate)");
    writer.exec("pragma wal_autocheckpoint = 0");

    // Prime cache.
    const first = readAgyAppConversations(NOW, 3600_000, file);
    expect(first.map((v) => v.key)).toEqual(["agy-app:c1"]);
    expect(first[0]!.status).toBe("idle");

    // Time progression on cached rows still transitions idle -> recent after ACTIVE_WINDOW_MS.
    const aged = readAgyAppConversations(NOW + ACTIVE_WINDOW_MS + 61_000, 3600_000, file);
    expect(aged[0]!.status).toBe("recent");

    const mainBefore = fs.statSync(file);
    writer
      .prepare("insert into conversation_summaries values ('c2', 'WAL-only chat', 'CASCADE_RUN_STATUS_RUNNING', '', '[]', ?, 0, '', '')")
      .run(new Date(NOW - 5_000).toISOString());

    const mainAfter = fs.statSync(file);
    expect(mainAfter.size).toBe(mainBefore.size);
    expect(mainAfter.mtimeMs).toBe(mainBefore.mtimeMs);

    const second = readAgyAppConversations(NOW, 3600_000, file);
    expect(second.map((v) => v.key)).toEqual(["agy-app:c2", "agy-app:c1"]);
    expect(second[0]!.title).toBe("WAL-only chat");
    expect(second[0]!.status).toBe("working");
  });

  it("detects a WAL-mode commit without checkpoint in createAgyCliReader without creating sidecars on non-WAL DBs", () => {
    const dir = makeTempDir("agy-cli-wal-");
    const file = path.join(dir, "conversation_summaries.db");
    const writer = new DatabaseSync(file);
    writers.push(writer);
    writer.exec("pragma journal_mode = wal");
    writer.exec("create table conversation_summaries (conversation_id text primary key, title text, last_modified_time text)");
    writer
      .prepare("insert into conversation_summaries values (?, ?, ?)")
      .run("s1", "Old CLI Title", new Date(NOW - 60_000).toISOString());
    writer.exec("pragma wal_checkpoint(truncate)");
    writer.exec("pragma wal_autocheckpoint = 0");

    const reader = createAgyCliReader(file, 5000);
    expect(reader.read(["s1"], NOW).get("s1")?.title).toBe("Old CLI Title");

    const mainBefore = fs.statSync(file);
    writer.prepare("update conversation_summaries set title = ? where conversation_id = ?").run("New WAL CLI Title", "s1");

    const mainAfter = fs.statSync(file);
    expect(mainAfter.size).toBe(mainBefore.size);
    expect(mainAfter.mtimeMs).toBe(mainBefore.mtimeMs);

    // After TTL elapses, WAL change invalidates fingerprint and returns the updated title.
    expect(reader.read(["s1"], NOW + 5000).get("s1")?.title).toBe("New WAL CLI Title");
  });

  it("parses valid WAL headers and rejects malformed buffers", () => {
    const buf = Buffer.alloc(32);
    buf.writeUInt32BE(0x377f0682, 0);
    buf.writeUInt32BE(3007000, 4);
    buf.writeUInt32BE(4096, 8);
    buf.writeUInt32BE(7, 12);
    buf.writeUInt32BE(0x11223344, 16);
    buf.writeUInt32BE(0x55667788, 20);
    const walSize = 32 + 3 * (24 + 4096);
    const parsed = parseWalHeader(buf, walSize);
    expect(parsed).toMatchObject({
      magic: 0x377f0682,
      formatVersion: 3007000,
      pageSize: 4096,
      checkpointSeq: 7,
      salt1: 0x11223344,
      salt2: 0x55667788,
      frameCount: 3,
    });
    expect(parseWalHeader(Buffer.alloc(16), 16)).toBeNull();
    expect(parseWalHeader(Buffer.alloc(32), 32)).toBeNull();
  });
});

describe("file-based reader caching freshness", () => {
  it("reuses unchanged claudeApp files while updating status on clock advance and invalidating on edits/deletions", async () => {
    const dir = makeTempDir("claude-app-cache-");
    const leaf = path.join(dir, "acct", "org");
    fs.mkdirSync(leaf, { recursive: true });
    const file = path.join(leaf, "local_chat-1.json");
    fs.writeFileSync(
      file,
      JSON.stringify({ sessionId: "local_chat-1", title: "Original", cwd: "/repo", lastActivityAt: NOW - 1000 }),
    );

    const v1 = await readClaudeAppSessions(NOW, 3600_000, dir);
    expect(v1).toHaveLength(1);
    expect(v1[0]!.title).toBe("Original");
    expect(v1[0]!.status).toBe("active");

    // Advance clock past ACTIVE_WINDOW_MS without touching the file: status must update active -> recent.
    const v2 = await readClaudeAppSessions(NOW + ACTIVE_WINDOW_MS + 5000, 3600_000, dir);
    expect(v2[0]!.status).toBe("recent");

    // Modify file: cache must invalidate and return new title.
    fs.writeFileSync(
      file,
      JSON.stringify({ sessionId: "local_chat-1", title: "Updated Title", cwd: "/repo", lastActivityAt: NOW }),
    );
    const v3 = await readClaudeAppSessions(NOW, 3600_000, dir);
    expect(v3[0]!.title).toBe("Updated Title");

    // Delete file: cache must prune it.
    fs.unlinkSync(file);
    const v4 = await readClaudeAppSessions(NOW, 3600_000, dir);
    expect(v4).toHaveLength(0);
  });

  it("picks up metadata and transcript mtime changes in readClaudeSubagents", async () => {
    const projectsDir = makeTempDir("claude-sub-cache-");
    const subDir = path.join(projectsDir, "-repo", "sess-1", "subagents");
    fs.mkdirSync(subDir, { recursive: true });
    const metaFile = path.join(subDir, "agent-sub1.meta.json");
    const jsonlFile = path.join(subDir, "agent-sub1.jsonl");
    fs.writeFileSync(metaFile, JSON.stringify({ agentType: "Explore", description: "Step 1", finished: false }));
    fs.writeFileSync(jsonlFile, "{}\n");
    const mtime = new Date(NOW - 1000);
    fs.utimesSync(jsonlFile, mtime, mtime);

    const parent: AgentView = {
      id: "p1",
      key: "claude-app:local_p1",
      source: "claude-app",
      kind: "claude",
      title: "Parent",
      status: "active",
      projects: ["/repo"],
      lastActivityAt: NOW,
      role: "unassigned",
      roleNote: "",
      parentKey: null,
      parentSource: null,
      app: { id: "local_p1", model: null, cliSessionId: "sess-1" },
    };

    const s1 = await readClaudeSubagents([parent], NOW, 3600_000, new Set(), projectsDir);
    expect(s1).toHaveLength(1);
    expect(s1[0]!.title).toBe("Step 1");
    expect(s1[0]!.status).toBe("active");

    fs.writeFileSync(metaFile, JSON.stringify({ agentType: "Explore", description: "Step 2 Done", finished: true }));
    const s2 = await readClaudeSubagents([parent], NOW, 3600_000, new Set(), projectsDir);
    expect(s2[0]!.title).toBe("Step 2 Done");
    expect(s2[0]!.status).toBe("done");
  });

  it("keeps readClaudeUsage stale/headroom exact on cache hits and detects file updates", () => {
    const dir = makeTempDir("claude-usage-cache-");
    const file = path.join(dir, "claude.json");
    fs.writeFileSync(
      file,
      JSON.stringify({
        updatedAt: NOW,
        rate_limits: { five_hour: { used_percentage: 25, resets_at: Math.floor((NOW + 3600_000) / 1000) } },
      }),
    );

    const u1 = readClaudeUsage(file, NOW);
    expect(u1.stale).toBe(false);
    expect(u1.headroom).toBe(75);

    // Same file, later clock past USAGE_STALE_MS: stale must become true and headroom null.
    const u2 = readClaudeUsage(file, NOW + USAGE_STALE_MS + 1000);
    expect(u2.stale).toBe(true);
    expect(u2.headroom).toBeNull();

    // Update file on disk: cache must invalidate immediately.
    fs.writeFileSync(
      file,
      JSON.stringify({
        updatedAt: NOW + USAGE_STALE_MS + 1000,
        rate_limits: { five_hour: { used_percentage: 40, resets_at: Math.floor((NOW + USAGE_STALE_MS + 3600_000) / 1000) } },
      }),
    );
    const u3 = readClaudeUsage(file, NOW + USAGE_STALE_MS + 1000);
    expect(u3.stale).toBe(false);
    expect(u3.headroom).toBe(60);
  });

  it("detects both new rollouts and modified rollouts in older day folders in readCodexUsage", () => {
    const dir = makeTempDir("codex-usage-cache-");
    const oldDay = path.join(dir, "2026", "12", "01");
    fs.mkdirSync(oldDay, { recursive: true });
    const oldFile = path.join(oldDay, "rollout-old.jsonl");
    const line1 = JSON.stringify({
      timestamp: new Date(NOW - 60_000).toISOString(),
      payload: { rate_limits: { plan_type: "pro", primary: { used_percent: 20, resets_at: Math.floor((NOW + 3600_000) / 1000), window_minutes: 300 } } },
    });
    fs.writeFileSync(oldFile, `${line1}\n`);

    const u1 = readCodexUsage(dir, NOW);
    expect(u1.headroom).toBe(80);

    // Append a newer rate_limits event to the existing old-day rollout (dir mtime stays unchanged).
    const line2 = JSON.stringify({
      timestamp: new Date(NOW - 10_000).toISOString(),
      payload: { rate_limits: { plan_type: "pro", primary: { used_percent: 35, resets_at: Math.floor((NOW + 3600_000) / 1000), window_minutes: 300 } } },
    });
    fs.appendFileSync(oldFile, `${line2}\n`);
    const bumped = new Date(NOW);
    fs.utimesSync(oldFile, bumped, bumped);

    const u2 = readCodexUsage(dir, NOW);
    expect(u2.headroom).toBe(65);
  });
});
