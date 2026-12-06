// M2a PR #42 regressions:
// 1. Stable human read boundary across quiet rebuilds & delayed mark-read clicks even when seq shifts.
// 2. Coordinated scans & rebuilds (coalesced follow-up scans, destructive reset runs strictly after active scan).
// 3. Event-loop yields across discovery, many short/unchanged files, and large files (with pending callback proof).
// 4. Bounded first-boot historical backfill window (default 30 days) with old-session resume pickup & no old-file import on later polls.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Registry } from "../server/registry.ts";
import { DEFAULT_BACKFILL_DAYS, TranscriptIndexer } from "../server/transcriptIndexer.ts";

const tmpDirs: string[] = [];
function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-m2a-reg-"));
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

describe("M2a PR #42 regressions", () => {
  it("1. preserves seen-new and unread boundaries across rebuilds and delayed mark-read clicks even when seq shifts", async () => {
    const dir = makeTmpDir();
    const codexDir = path.join(dir, "codex");
    const claudeDir = path.join(dir, "claude");
    const leaf = path.join(codexDir, "2026", "12", "05");
    fs.mkdirSync(leaf, { recursive: true });
    fs.mkdirSync(claudeDir, { recursive: true });

    const reg = new Registry(":memory:");
    const indexer = new TranscriptIndexer(reg.transcripts, { codexDir, claudeDir });

    // Initial seed with one old file so subsequent files are post-seed.
    fs.writeFileSync(
      path.join(leaf, "01-seed.jsonl"),
      [codexMeta("seed-s"), codexItem("seed-1", "agentMessage", "Seeded msg", "2026-12-05T09:00:00Z")].join("\n") + "\n",
    );
    await indexer.scanOnce();

    // Post-seed session A: 2 assistant replies; human marks ONLY the first one read!
    const fileA = path.join(leaf, "02-session-a.jsonl");
    fs.writeFileSync(
      fileA,
      [
        codexMeta("sess-a"),
        codexItem("a-1", "agentMessage", "Reply 1 (read)", "2026-12-05T10:00:01Z"),
        codexItem("a-2", "agentMessage", "Reply 2 (unread)", "2026-12-05T10:00:02Z"),
      ].join("\n") + "\n",
    );
    // Post-seed session B: newly discovered (blue, human_seen_new = 0), 1 user msg.
    const fileB = path.join(leaf, "03-session-b.jsonl");
    fs.writeFileSync(
      fileB,
      [codexMeta("sess-b"), codexItem("b-1", "userMessage", "New thread hello", "2026-12-05T10:00:03Z")].join("\n") + "\n",
    );
    await indexer.scanOnce();

    const histABefore = reg.transcripts.getHistory("codex:sess-a");
    const firstMsgA = histABefore.messages[0]!;
    const secondMsgA = histABefore.messages[1]!;
    // Mark only a-1 read; a-2 remains unread!
    reg.transcripts.markRead([{ sessionId: "codex:sess-a", displayedHighWaterSeq: firstMsgA.seq, markSeenNew: true }]);

    // Capture a delayed mark-read payload for a-2 BEFORE rebuild (its seq will shift after rebuild!)
    const triageBefore = reg.transcripts.triageSnapshot([]);
    expect(triageBefore.bySessionId["codex:sess-a"]?.unreadCount).toBe(1);
    expect(triageBefore.bySessionId["codex:sess-a"]?.hasNew).toBe(false);
    expect(triageBefore.bySessionId["codex:sess-b"]?.hasNew).toBe(true);
    expect(triageBefore.bySessionId["codex:sess-b"]?.state).toBe("new");

    const delayedHighWaterSeq = triageBefore.bySessionId["codex:sess-a"]!.latestAssistantSeq;
    const delayedHighWaterUid = triageBefore.bySessionId["codex:sess-a"]!.latestAssistantUid!;
    expect(delayedHighWaterUid).toBe("id:a-2");

    // Append a 3rd reply a-3 BEFORE rebuild so delayed click on a-2 must NOT erase a-3!
    fs.appendFileSync(fileA, codexItem("a-3", "agentMessage", "Reply 3 (arrived after display)", "2026-12-05T10:00:04Z") + "\n");

    // Run coordinated rebuild + full replay -> SQLite autoincrement assigns strictly HIGHER seqs!
    await indexer.rebuildAndScan();

    const histAAfter = reg.transcripts.getHistory("codex:sess-a");
    expect(histAAfter.messages).toHaveLength(3);
    // Confirm seq numbers actually changed across rebuild!
    expect(histAAfter.messages[0]!.seq).toBeGreaterThan(secondMsgA.seq);

    const triageAfterRebuild = reg.transcripts.triageSnapshot([]);
    // Session A preserved exact boundary: a-1 read, a-2 and a-3 unread (2 unread), seen_new stayed true!
    expect(triageAfterRebuild.bySessionId["codex:sess-a"]?.unreadCount).toBe(2);
    expect(triageAfterRebuild.bySessionId["codex:sess-a"]?.hasNew).toBe(false);
    // Session B preserved human_seen_new = 0 (still blue/new)!
    expect(triageAfterRebuild.bySessionId["codex:sess-b"]?.hasNew).toBe(true);
    expect(triageAfterRebuild.bySessionId["codex:sess-b"]?.state).toBe("new");

    // Delayed mark-read click arrives with pre-rebuild seq + stable uid ("id:a-2") -> resolves a-2's NEW seq,
    // marks a-2 read, and leaves a-3 UNREAD!
    reg.transcripts.markRead([
      {
        sessionId: "codex:sess-a",
        displayedHighWaterSeq: delayedHighWaterSeq,
        displayedHighWaterUid: delayedHighWaterUid,
        markSeenNew: true,
      },
    ]);
    const triageAfterDelayed = reg.transcripts.triageSnapshot([]);
    expect(triageAfterDelayed.bySessionId["codex:sess-a"]?.unreadCount).toBe(1);
    expect(triageAfterDelayed.bySessionId["codex:sess-a"]?.state).toBe("unread");
    reg.close();
  });

  it("2. coordinates concurrent scans (coalesced follow-up) and forces rebuild strictly after active scan with zero lost chunks", async () => {
    const dir = makeTmpDir();
    const codexDir = path.join(dir, "codex");
    const claudeDir = path.join(dir, "claude");
    const leaf = path.join(codexDir, "2026", "12", "05");
    fs.mkdirSync(leaf, { recursive: true });
    fs.mkdirSync(claudeDir, { recursive: true });

    const bigFile = path.join(leaf, "multi-chunk.jsonl");
    const pad = "chunk-payload ".repeat(260);
    const lines = [
      codexMeta("chunk-sess"),
      codexItem("c-1", "agentMessage", `First chunk msg ${pad}`, "2026-12-05T10:00:01Z"),
      codexItem("c-2", "agentMessage", `Second chunk msg ${pad}`, "2026-12-05T10:00:02Z"),
      codexItem("c-3", "agentMessage", `Third chunk msg ${pad}`, "2026-12-05T10:00:03Z"),
    ];
    fs.writeFileSync(bigFile, lines.join("\n") + "\n");

    const reg = new Registry(":memory:");
    let pauseOnFirstChunkYield = true;
    let releasePause!: () => void;
    let hitPause!: () => void;
    const paused = new Promise<void>((r) => {
      hitPause = r;
    });

    const indexer = new TranscriptIndexer(reg.transcripts, {
      codexDir,
      claudeDir,
      maxChunkBytes: 4096,
      yieldBetweenChunks: async () => {
        if (pauseOnFirstChunkYield) {
          pauseOnFirstChunkYield = false;
          hitPause();
          await new Promise<void>((r) => {
            releasePause = r;
          });
        } else {
          await new Promise<void>((r) => setImmediate(r));
        }
      },
    });

    // Start active multi-chunk scan and pause right after chunk 1 commits.
    const scanPromise = indexer.scanOnce();
    await paused;

    // While paused mid-file:
    // (a) Append a 4th message AND enqueue a concurrent scanOnce() -> must coalesce, NOT drop!
    // (b) Trigger rebuildAndScan() -> must wait for active scan to abort, then wipe and replay ALL chunks from byte 0!
    fs.appendFileSync(bigFile, codexItem("c-4", "agentMessage", "Appended mid-scan msg", "2026-12-05T10:00:04Z") + "\n");
    const coalescedFollowUp = indexer.scanOnce();
    const rebuildPromise = indexer.rebuildAndScan();

    // Release the paused active scan.
    releasePause();

    const [, rebuildReport, followUpReport] = await Promise.all([scanPromise, rebuildPromise, coalescedFollowUp]);
    expect(rebuildReport.messagesInserted).toBe(4);
    // Coalesced follow-up completed cleanly after rebuild without dropping the caller.
    expect(followUpReport.filesDiscovered).toBe(1);

    // ALL 4 messages (including chunk 1 AND mid-scan append) are present and searchable!
    const hist = reg.transcripts.getHistory("codex:chunk-sess");
    expect(hist.messages).toHaveLength(4);
    expect(hist.messages[0]!.body).toContain("First chunk msg");
    expect(hist.messages[3]!.body).toContain("Appended mid-scan msg");
    reg.close();
  });

  it("3. yields to the event loop across discovery, many short files, and unchanged files so pending callbacks run mid-scan", async () => {
    const dir = makeTmpDir();
    const codexDir = path.join(dir, "codex");
    const claudeDir = path.join(dir, "claude");
    fs.mkdirSync(claudeDir, { recursive: true });

    // Create 24 nested directories with 24 tiny single-line files (each well under maxChunkBytes).
    for (let i = 0; i < 24; i++) {
      const sub = path.join(codexDir, "2026", "12", String(i + 1).padStart(2, "0"));
      fs.mkdirSync(sub, { recursive: true });
      fs.writeFileSync(
        path.join(sub, `short-${i}.jsonl`),
        [codexMeta(`short-${i}`), codexItem(`m-${i}`, "agentMessage", `Hi ${i}`, "2026-12-05T10:00:00Z")].join("\n") + "\n",
      );
    }

    const reg = new Registry(":memory:");
    let yieldCount = 0;
    const indexer = new TranscriptIndexer(reg.transcripts, {
      codexDir,
      claudeDir,
      yieldEveryFiles: 4,
      yieldEveryDirs: 4,
      yieldBetweenChunks: async () => {
        yieldCount++;
        await new Promise<void>((r) => setImmediate(r));
      },
    });

    // Pass 1: 24 short files + 24 dirs -> pending event-loop callback MUST fire BEFORE scanOnce resolves!
    let callbackRanBeforePass1Done = false;
    let pass1Done = false;
    setImmediate(() => {
      if (!pass1Done) callbackRanBeforePass1Done = true;
    });
    const r1 = await indexer.scanOnce();
    pass1Done = true;
    expect(r1.filesScanned).toBe(24);
    expect(yieldCount).toBeGreaterThanOrEqual(6);
    expect(callbackRanBeforePass1Done).toBe(true);

    // Pass 2: all 24 files are now UNCHANGED -> must STILL yield and let a pending callback run!
    const yieldsBeforePass2 = yieldCount;
    let callbackRanBeforePass2Done = false;
    let pass2Done = false;
    setImmediate(() => {
      if (!pass2Done) callbackRanBeforePass2Done = true;
    });
    const r2 = await indexer.scanOnce();
    pass2Done = true;
    expect(r2.filesScanned).toBe(0);
    expect(yieldCount - yieldsBeforePass2).toBeGreaterThanOrEqual(6);
    expect(callbackRanBeforePass2Done).toBe(true);
    reg.close();
  });

  it("4. bounds first-boot backfill to configurable window (default 30d), keeps old files skipped on later polls, and picks up resumed old sessions", async () => {
    const dir = makeTmpDir();
    const codexDir = path.join(dir, "codex");
    const claudeDir = path.join(dir, "claude");
    const leaf = path.join(codexDir, "2026", "12", "05");
    fs.mkdirSync(leaf, { recursive: true });
    fs.mkdirSync(claudeDir, { recursive: true });

    const now = Date.UTC(2026, 11, 5, 18, 0, 0);
    const DAY = 24 * 60 * 60 * 1000;

    const recentFile = path.join(leaf, "recent.jsonl");
    fs.writeFileSync(
      recentFile,
      [codexMeta("recent-1"), codexItem("rec-1", "agentMessage", "Recent message", "2026-12-04T10:00:00Z")].join("\n") + "\n",
    );
    fs.utimesSync(recentFile, new Date(now - 2 * DAY), new Date(now - 2 * DAY));

    const oldSkippedFile = path.join(leaf, "old-stays-old.jsonl");
    fs.writeFileSync(
      oldSkippedFile,
      [codexMeta("old-static"), codexItem("os-1", "agentMessage", "Ancient untouched history", "2026-09-01T10:00:00Z")].join("\n") + "\n",
    );
    fs.utimesSync(oldSkippedFile, new Date(now - 60 * DAY), new Date(now - 60 * DAY));

    const oldResumedFile = path.join(leaf, "old-resumes-later.jsonl");
    fs.writeFileSync(
      oldResumedFile,
      [codexMeta("old-resume"), codexItem("or-1", "agentMessage", "Older session part 1", "2026-09-10T10:00:00Z")].join("\n") + "\n",
    );
    fs.utimesSync(oldResumedFile, new Date(now - 45 * DAY), new Date(now - 45 * DAY));

    const reg = new Registry(":memory:");
    const indexer = new TranscriptIndexer(reg.transcripts, {
      codexDir,
      claudeDir,
      now: () => now,
    });
    expect(indexer.getBackfillDays()).toBe(DEFAULT_BACKFILL_DAYS);

    // First boot: only recentFile is eligible; both 45d/60d old files are skipped.
    const first = await indexer.scanOnce();
    expect(first.filesDiscovered).toBe(3);
    expect(first.filesEligible).toBe(1);
    expect(first.filesSkippedOld).toBe(2);
    expect(reg.transcripts.getHistory("codex:recent-1").messages).toHaveLength(1);
    expect(reg.transcripts.getHistory("codex:old-static").messages).toHaveLength(0);
    expect(reg.transcripts.getHistory("codex:old-resume").messages).toHaveLength(0);

    // Ordinary later poll MUST NOT import skipped old history!
    const second = await indexer.scanOnce();
    expect(second.filesSkippedOld).toBe(2);
    expect(second.messagesInserted).toBe(0);
    expect(reg.transcripts.getHistory("codex:old-static").messages).toHaveLength(0);
    expect(reg.transcripts.getHistory("codex:old-resume").messages).toHaveLength(0);

    // Now older session resumes (new write updates its mtime into the active window)!
    fs.appendFileSync(
      oldResumedFile,
      codexItem("or-2", "agentMessage", "Resumed reply today", "2026-12-05T17:55:00Z") + "\n",
    );
    fs.utimesSync(oldResumedFile, new Date(now - 60_000), new Date(now - 60_000));

    const third = await indexer.scanOnce();
    expect(third.filesEligible).toBe(2);
    expect(third.filesSkippedOld).toBe(1);
    expect(reg.transcripts.getHistory("codex:old-resume").messages.map((m) => m.body)).toEqual([
      "Older session part 1",
      "Resumed reply today",
    ]);
    // Meanwhile untouched old-static STILL stays skipped!
    expect(reg.transcripts.getHistory("codex:old-static").messages).toHaveLength(0);
    reg.close();
  });
});
