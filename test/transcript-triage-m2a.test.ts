// M2a regression suite: single-store JSONL indexer, EN/KO FTS5 search, explicit identity joins,
// three-state attention triage, canonical parent rollup (never walking M5 collab edges),
// HTTP routes, and FixtureStore parity.

import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Registry, RegistryError } from "../server/registry.ts";
import { TranscriptIndexer } from "../server/transcriptIndexer.ts";
import { handleTranscriptRoute } from "../server/transcriptRoutes.ts";
import { computeCanonicalAttentionRollups } from "../shared/triage.ts";
import type { AgentView, IdeaView, WorkstreamView } from "../shared/types.ts";
import {
  markTriageRead,
  readTranscriptHistory,
  readTriage,
  searchTranscripts,
} from "../web/src/api.ts";
import { FixtureStore, setRuntimeFixtureForTest } from "../web/src/fixtureMode.ts";
import { loadFixtureDataset } from "../web/src/fixtures/m1aFixtures.ts";

const tmpDirs: string[] = [];
function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-m2a-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  setRuntimeFixtureForTest(null);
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

function makeAgent(partial: Partial<AgentView> & Pick<AgentView, "id" | "key" | "source" | "kind" | "title">): AgentView {
  return {
    status: "idle",
    projects: [],
    lastActivityAt: 1_700_000_000_000,
    role: "unassigned",
    roleNote: "",
    parentKey: null,
    parentSource: null,
    ...partial,
  };
}

function codexMeta(id: string): string {
  return JSON.stringify({ type: "session_meta", timestamp: "2026-12-05T10:00:00Z", payload: { id, cwd: "/tmp/proj" } });
}

function codexItem(id: string, kind: "userMessage" | "agentMessage", text: string, ts: string, phase?: string): string {
  return JSON.stringify({
    type: "event_msg",
    timestamp: ts,
    payload: {
      type: "item_completed",
      item: {
        id,
        type: kind,
        ...(phase ? { phase } : {}),
        content: [{ type: "text", text }],
      },
    },
  });
}

function claudeLine(
  uuid: string,
  sessionId: string,
  type: "user" | "assistant",
  content: unknown,
  extra: Record<string, unknown> = {},
): string {
  return JSON.stringify({
    type,
    uuid,
    sessionId,
    timestamp: "2026-12-05T10:01:00Z",
    message: { role: type, content, ...(extra.stop_reason ? { stop_reason: extra.stop_reason } : {}) },
    ...(extra.isSidechain ? { isSidechain: true } : {}),
    ...(extra.isMeta ? { isMeta: true } : {}),
  });
}

describe("M2a TranscriptStore & TranscriptIndexer", () => {
  it("adds only planned M2a tables, preserves existing data, and rebuilds index without dropping human_read_cursors", async () => {
    const dir = makeTmpDir();
    const dbFile = path.join(dir, "registry.db");
    const codexDir = path.join(dir, "codex");
    const claudeDir = path.join(dir, "claude");
    fs.mkdirSync(path.join(codexDir, "2026", "12", "05"), { recursive: true });
    fs.mkdirSync(claudeDir, { recursive: true });

    const reg = new Registry(dbFile);
    const ws = reg.createWorkstream("Keep WS", null);
    const idea = reg.addIdea(ws.id, "Keep Idea", "", "user", false);

    const f1 = path.join(codexDir, "2026", "12", "05", "rollout-1.jsonl");
    fs.writeFileSync(
      f1,
      [
        codexMeta("thread-keep"),
        codexItem("m1", "userMessage", "Hello world", "2026-12-05T10:00:01Z"),
        codexItem("m2", "agentMessage", "Initial reply", "2026-12-05T10:00:02Z"),
      ].join("\n") + "\n",
    );

    const indexer = new TranscriptIndexer(reg.transcripts, { codexDir, claudeDir });
    const first = await indexer.scanOnce();
    expect(first.quietSeed).toBe(true);
    expect(first.messagesInserted).toBe(2);

    // Durable cursor seeded quietly (no unread flood).
    const cursorBefore = reg.transcripts.getCursor("codex:thread-keep");
    expect(cursorBefore?.human_seen_new).toBe(1);
    expect(cursorBefore?.human_seen_seq).toBe(2);

    // Rebuild index -> drops derived search index only; durable cursors & AM tables survive.
    reg.transcripts.rebuildIndex();
    expect(reg.transcripts.hasIndexedFiles()).toBe(false);
    expect(reg.transcripts.getCursor("codex:thread-keep")?.human_seen_new).toBe(1);
    expect(reg.getWorkstream(ws.id)?.name).toBe("Keep WS");
    expect(reg.getIdea(idea.id)?.name).toBe("Keep Idea");

    // Re-scan quietly restores searchability without losing durable cursor.
    const rebuilt = await indexer.scanOnce({ forceQuietSeed: true });
    expect(rebuilt.messagesInserted).toBe(2);
    expect(reg.transcripts.searchMessages("Initial reply", []).hits).toHaveLength(1);
    expect(reg.transcripts.triageSnapshot([]).totalUnread).toBe(0);
    reg.close();
  });

  it("handles partial UTF-8 lines, malformed/oversized lines, same-inode truncation+regrowth, rotation, dedup vs repeated utterances, and human-attention filtering", async () => {
    const dir = makeTmpDir();
    const codexDir = path.join(dir, "codex");
    const claudeDir = path.join(dir, "claude");
    const codexLeaf = path.join(codexDir, "2026", "12", "05");
    const claudeLeaf = path.join(claudeDir, "proj-a");
    fs.mkdirSync(codexLeaf, { recursive: true });
    fs.mkdirSync(claudeLeaf, { recursive: true });

    const reg = new Registry(":memory:");
    const indexer = new TranscriptIndexer(reg.transcripts, {
      codexDir,
      claudeDir,
      maxLineBytes: 4096,
      maxChunkBytes: 4096,
    });

    // 1. Partial UTF-8 line (split mid-Korean 3-byte char "한") + malformed + oversized + human-attention filter
    const codexFile = path.join(codexLeaf, "session-a.jsonl");
    const fullKoLine = Buffer.from(
      codexItem("ko-1", "agentMessage", "한국어 멀티바이트 테스트 완료", "2026-12-05T10:00:05Z") + "\n",
      "utf8",
    );
    const splitPoint = fullKoLine.indexOf(Buffer.from("한", "utf8")) + 1; // right inside a 3-byte UTF-8 sequence!
    const oversized = JSON.stringify({ type: "event_msg", payload: { huge: "x".repeat(6000) } });

    const part1 = Buffer.concat([
      Buffer.from(
        [
          codexMeta("codex-a"),
          "{not valid json",
          oversized,
          codexItem("ignore-1", "agentMessage", "Internal narration", "2026-12-05T10:00:01Z", "commentary"),
          codexItem("ignore-2", "userMessage", "<environment_context>hidden</environment_context>", "2026-12-05T10:00:02Z"),
          codexItem("ignore-3", "userMessage", "[Agent Manager] wake notice", "2026-12-05T10:00:03Z"),
          // Repeated identical utterances without explicit item.id -> distinct offsets preserved!
          JSON.stringify({
            type: "event_msg",
            timestamp: "2026-12-05T10:00:03Z",
            payload: { type: "item_completed", item: { type: "userMessage", content: [{ type: "text", text: "ok" }] } },
          }),
          JSON.stringify({
            type: "event_msg",
            timestamp: "2026-12-05T10:00:04Z",
            payload: { type: "item_completed", item: { type: "userMessage", content: [{ type: "text", text: "ok" }] } },
          }),
        ].join("\n") + "\n",
        "utf8",
      ),
      fullKoLine.subarray(0, splitPoint),
    ]);
    fs.writeFileSync(codexFile, part1);

    // Also verify legacy Codex user_message repeated utterances work when no item_completed is present.
    const legacyCodexFile = path.join(codexLeaf, "session-legacy.jsonl");
    fs.writeFileSync(
      legacyCodexFile,
      [
        codexMeta("codex-legacy"),
        JSON.stringify({ type: "event_msg", timestamp: "2026-12-05T10:00:03Z", payload: { type: "user_message", message: "ok" } }),
        JSON.stringify({ type: "event_msg", timestamp: "2026-12-05T10:00:04Z", payload: { type: "user_message", message: "ok" } }),
      ].join("\n") + "\n",
    );

    // Claude file with tool_use, sidechain, meta, system-reminder filtered out + real message kept
    const claudeFile = path.join(claudeLeaf, "cli-1.jsonl");
    fs.writeFileSync(
      claudeFile,
      [
        claudeLine("c-tool", "cli-1", "assistant", [{ type: "text", text: "Let me run a tool" }, { type: "tool_use", name: "Bash" }], { stop_reason: "tool_use" }),
        claudeLine("c-side", "cli-1", "assistant", [{ type: "text", text: "Sidechain text" }], { isSidechain: true }),
        claudeLine("c-meta", "cli-1", "user", [{ type: "text", text: "Meta prompt" }], { isMeta: true }),
        claudeLine("c-sys", "cli-1", "user", [{ type: "text", text: "<system-reminder>hidden</system-reminder>" }]),
        claudeLine("c-ok", "cli-1", "assistant", [{ type: "text", text: "Clean Claude answer" }]),
        // Duplicate record with identical uuid must deduplicate!
        claudeLine("c-ok", "cli-1", "assistant", [{ type: "text", text: "Clean Claude answer" }]),
      ].join("\n") + "\n",
    );

    await indexer.scanOnce();
    let histA = reg.transcripts.getHistory("codex:codex-a");
    // Only the two distinct "ok" utterances were complete so far; partial Korean line was held back cleanly!
    expect(histA.messages.map((m) => m.body)).toEqual(["ok", "ok"]);
    expect(reg.transcripts.getHistory("codex:codex-legacy").messages.map((m) => m.body)).toEqual(["ok", "ok"]);
    expect(reg.transcripts.getHistory("claude:cli-1").messages.map((m) => m.body)).toEqual(["Clean Claude answer"]);

    // Append remaining UTF-8 bytes of the partial Korean line -> now parses intact!
    fs.appendFileSync(codexFile, fullKoLine.subarray(splitPoint));
    await indexer.scanOnce();
    histA = reg.transcripts.getHistory("codex:codex-a");
    expect(histA.messages.map((m) => m.body)).toEqual(["ok", "ok", "한국어 멀티바이트 테스트 완료"]);

    // 2. Crash/replay resilience: re-scanning unchanged file inserts 0 duplicates.
    const replay = await indexer.scanOnce();
    expect(replay.messagesInserted).toBe(0);

    // 3. Truncation + immediate regrowth on the SAME inode (larger than old size!)
    const origIno = fs.statSync(claudeFile, { bigint: true }).ino;
    const fd = fs.openSync(claudeFile, "w"); // O_TRUNC preserves inode!
    const regrownContent = [
      claudeLine("c-regrow-1", "cli-1", "user", [{ type: "text", text: "Fresh truncated session prompt with extra padding ".repeat(12) }]),
      claudeLine("c-regrow-2", "cli-1", "assistant", [{ type: "text", text: "Fresh regrown reply on same inode" }]),
    ].join("\n") + "\n";
    fs.writeSync(fd, regrownContent);
    fs.closeSync(fd);
    expect(fs.statSync(claudeFile, { bigint: true }).ino).toBe(origIno);

    const afterRegrow = await indexer.scanOnce();
    expect(afterRegrow.messagesInserted).toBe(2);
    expect(reg.transcripts.getHistory("claude:cli-1").messages.some((m) => m.body === "Fresh regrown reply on same inode")).toBe(true);

    // 4. Rotation (unlink + recreate with new inode at same path)
    fs.unlinkSync(claudeFile);
    fs.writeFileSync(
      claudeFile,
      claudeLine("c-rot-1", "cli-1", "assistant", [{ type: "text", text: "Rotated file message" }]) + "\n",
    );
    const afterRotate = await indexer.scanOnce();
    expect(afterRotate.messagesInserted).toBe(1);
    expect(reg.transcripts.getHistory("claude:cli-1").messages.some((m) => m.body === "Rotated file message")).toBe(true);

    reg.close();
  });

  it("supports EN Porter/diacritic FTS5 morphology and KO prefix + compound search", async () => {
    const dir = makeTmpDir();
    const codexDir = path.join(dir, "codex");
    const claudeDir = path.join(dir, "claude");
    fs.mkdirSync(path.join(codexDir, "2026", "12", "05"), { recursive: true });
    fs.mkdirSync(claudeDir, { recursive: true });

    const reg = new Registry(":memory:");
    const f = path.join(codexDir, "2026", "12", "05", "morph.jsonl");
    fs.writeFileSync(
      f,
      [
        codexMeta("morph-1"),
        codexItem("e1", "agentMessage", "The café server is running automated indexing pipelines.", "2026-12-05T10:00:01Z"),
        codexItem("k1", "agentMessage", "새 버전을 프로덕션에 배포했습니다. 서버오류입니다 로그 확인 필요.", "2026-12-05T10:00:02Z"),
      ].join("\n") + "\n",
    );

    const indexer = new TranscriptIndexer(reg.transcripts, { codexDir, claudeDir });
    await indexer.scanOnce();

    // English Porter stemming + diacritics folding
    expect(reg.transcripts.searchMessages("cafe", []).hits).toHaveLength(1);
    expect(reg.transcripts.searchMessages("runs index", []).hits).toHaveLength(1);
    // Korean prefix ("배포" -> "배포했습니다") and mid-word compound ("오류" -> "서버오류입니다")
    expect(reg.transcripts.searchMessages("배포", []).hits).toHaveLength(1);
    expect(reg.transcripts.searchMessages("오류", []).hits).toHaveLength(1);
    reg.close();
  });

  it("enforces explicit identity joins, three-state read separation, mid-click high-water mark-read, canonical-only rollup (no M5 edges), and non-blocking backfill", async () => {
    const dir = makeTmpDir();
    const codexDir = path.join(dir, "codex");
    const claudeDir = path.join(dir, "claude");
    fs.mkdirSync(path.join(codexDir, "2026", "12", "05"), { recursive: true });
    fs.mkdirSync(path.join(claudeDir, "p"), { recursive: true });

    const reg = new Registry(":memory:");
    const ws = reg.createWorkstream("WS Main", null);
    const ideaA = reg.addIdea(ws.id, "Idea A", "", "user", false);
    const ideaB = reg.addIdea(ws.id, "Idea B", "", "user", false);
    const ideaChildA = reg.addIdea(ideaA.id, "Child of A", "", "user", false);
    // Create an approved M5 collab edge between ideaA and ideaB -> rollup MUST NEVER walk this!
    reg.ideaLinks.createApprovedLink(ideaA.id, ideaB.id, { rationale: "collab edge" });

    // Seed an existing file quietly first so indexer is past initial import.
    const seedFile = path.join(codexDir, "2026", "12", "05", "seed.jsonl");
    fs.writeFileSync(seedFile, [codexMeta("seed-1"), codexItem("s1", "agentMessage", "Old history", "2026-12-05T09:00:00Z")].join("\n") + "\n");

    let yieldTicks = 0;
    const indexer = new TranscriptIndexer(reg.transcripts, {
      codexDir,
      claudeDir,
      maxChunkBytes: 4096,
      yieldBetweenChunks: async () => {
        yieldTicks++;
        await new Promise<void>((r) => setImmediate(r));
      },
    });
    const seedReport = await indexer.scanOnce();
    expect(seedReport.quietSeed).toBe(true);
    expect(reg.transcripts.triageSnapshot([]).totalUnread).toBe(0);

    // Now add a post-seed new session (blue) and an unread session (red) + large multi-chunk file to verify yields.
    const newBlueFile = path.join(codexDir, "2026", "12", "05", "blue.jsonl");
    fs.writeFileSync(newBlueFile, [codexMeta("thread-blue"), codexItem("b1", "userMessage", "Just started", "2026-12-05T10:00:00Z")].join("\n") + "\n");

    const redFile = path.join(claudeDir, "p", "cli-red.jsonl");
    const bigPadding = "word ".repeat(300);
    fs.writeFileSync(
      redFile,
      [
        claudeLine("r1", "cli-red", "assistant", [{ type: "text", text: `First unread reply ${bigPadding}` }]),
        claudeLine("r2", "cli-red", "assistant", [{ type: "text", text: `Second unread reply ${bigPadding}` }]),
        claudeLine("r3", "cli-red", "assistant", [{ type: "text", text: `Third unread reply ${bigPadding}` }]),
      ].join("\n") + "\n",
    );

    const incReport = await indexer.scanOnce();
    expect(incReport.quietSeed).toBe(false);
    expect(yieldTicks).toBeGreaterThan(0); // Backfill yielded between chunks!

    // Explicit joins:
    // - claudeRed joined by cliSessionId ("cli-red") on ideaChildA (canonical descendant of ideaA)
    // - codexBlue joined by app.id ("thread-blue") on ideaB
    // - agyAgent marked metadata_only
    // - fuzzyTwin has same title as claudeRed but no cliSessionId -> unmatched (NEVER fuzzy joined!)
    // - dup1 & dup2 claim same sessionId -> ambiguous
    const agRed = makeAgent({
      id: "ag-red",
      key: "claude-app:local_red",
      source: "claude-app",
      kind: "claude",
      title: "Shared Title",
      ideaId: ideaChildA.id,
      app: { id: "local_red", model: null, cliSessionId: "cli-red" },
    });
    const agBlue = makeAgent({
      id: "ag-blue",
      key: "codex-app:thread-blue",
      source: "codex-app",
      kind: "codex",
      title: "Blue Thread",
      ideaId: ideaB.id,
      app: { id: "thread-blue", model: null },
    });
    const agAgy = makeAgent({
      id: "ag-agy",
      key: "agy-app:conv-1",
      source: "agy-app",
      kind: "agy",
      title: "Agy Thread",
      app: { id: "conv-1", model: null },
    });
    const agFuzzyTwin = makeAgent({
      id: "ag-fuzzy",
      key: "claude-app:local_no_cli",
      source: "claude-app",
      kind: "claude",
      title: "Shared Title", // identical title, missing cliSessionId -> MUST NOT join!
      app: { id: "local_no_cli", model: null, cliSessionId: null },
    });
    const agDup1 = makeAgent({
      id: "ag-dup1",
      key: "codex:seed-1:a",
      source: "herdr",
      kind: "codex",
      title: "Dup 1",
      herdr: { paneId: "w1:p1", workspaceId: "w1", tabId: "w1:t1", name: null, focused: false, agentSession: "seed-1" },
    });
    const agDup2 = makeAgent({
      id: "ag-dup2",
      key: "codex:seed-1:b",
      source: "herdr",
      kind: "codex",
      title: "Dup 2",
      herdr: { paneId: "w1:p2", workspaceId: "w1", tabId: "w1:t1", name: null, focused: false, agentSession: "seed-1" },
    });
    const agents = [agRed, agBlue, agAgy, agFuzzyTwin, agDup1, agDup2];

    const triage = reg.transcripts.triageSnapshot(agents);
    // Snapshot triage contains NO full message bodies.
    expect(JSON.stringify(triage)).not.toContain("First unread reply");
    expect(triage.byAgentKey[agRed.key]?.coverage).toBe("indexed");
    expect(triage.byAgentKey[agRed.key]?.state).toBe("unread");
    expect(triage.byAgentKey[agRed.key]?.unreadCount).toBe(3);
    expect(triage.byAgentKey[agBlue.key]?.state).toBe("new");
    expect(triage.byAgentKey[agAgy.key]?.coverage).toBe("metadata_only");
    expect(triage.byAgentKey[agFuzzyTwin.key]?.coverage).toBe("unmatched");
    expect(triage.byAgentKey[agDup1.key]?.coverage).toBe("ambiguous");
    expect(triage.byAgentKey[agDup2.key]?.coverage).toBe("ambiguous");

    // Canonical parent rollup:
    // - ideaA inherits RED from canonical child ideaChildA
    // - ideaB has ONLY BLUE (does NOT inherit RED across the approved M5 collab link ideaA <-> ideaB!)
    // - workstream WS Main gets RED (red-before-blue)
    const wsView: WorkstreamView = { id: ws.id, name: ws.name, mainId: null, threadIds: [], orchestratorId: null };
    const ideaViews: IdeaView[] = [ideaA, ideaB, ideaChildA].map((i) => ({
      id: i.id,
      workstreamId: i.workstream_id,
      parentId: i.parent_id,
      name: i.name,
      description: i.description,
      status: i.status,
      pending: i.pending,
      latestFinding: null,
      rationale: null,
      pendingReason: null,
      proposedBy: null,
      proposedAt: null,
      hasPlan: false,
    }));
    const rollups = computeCanonicalAttentionRollups([wsView], ideaViews, agents, triage);
    expect(rollups.byIdeaId.get(ideaA.id)?.state).toBe("unread");
    expect(rollups.byIdeaId.get(ideaA.id)?.unreadCount).toBe(3);
    expect(rollups.byIdeaId.get(ideaB.id)?.state).toBe("new");
    expect(rollups.byIdeaId.get(ideaB.id)?.unreadCount).toBe(0);
    expect(rollups.byWorkstreamId.get(ws.id)?.state).toBe("unread");

    // Queue an agent inbox message on a real registry agent to prove human markRead NEVER touches messages.read_at!
    const regAgent = reg.reconcile([agRed], Date.now(), false).get(agRed.key)!;
    reg.logMessage({
      from_agent_id: null,
      to_agent_id: regAgent.id,
      text: "Agent inbox payload",
      sent_at: Date.now(),
      via: "am",
      outcome: "queued",
      error: null,
      read_at: null,
    });
    expect(reg.inbox(regAgent.id)).toHaveLength(1);

    // Mid-click arrival test: user saw displayedHighWaterSeq = latestSeqBefore, then r4 arrives before markRead!
    const displayedSeq = triage.byAgentKey[agRed.key]!.latestAssistantSeq;
    fs.appendFileSync(redFile, claudeLine("r4", "cli-red", "assistant", [{ type: "text", text: "Arrived mid-click" }]) + "\n");
    await indexer.scanOnce();

    reg.transcripts.markRead([
      { sessionId: "claude:cli-red", displayedHighWaterSeq: displayedSeq, markSeenNew: true },
      { sessionId: "codex:thread-blue", displayedHighWaterSeq: 0, markSeenNew: true },
    ]);

    const afterMark = reg.transcripts.triageSnapshot(agents);
    // Mid-click reply r4 was NOT erased!
    expect(afterMark.byAgentKey[agRed.key]?.unreadCount).toBe(1);
    expect(afterMark.byAgentKey[agRed.key]?.state).toBe("unread");
    // Blue thread acknowledged -> clear!
    expect(afterMark.byAgentKey[agBlue.key]?.state).toBe("clear");
    expect(afterMark.byAgentKey[agBlue.key]?.hasNew).toBe(false);
    // Agent inbox message STILL unread (messages.read_at untouched)!
    expect(reg.inbox(regAgent.id)).toHaveLength(1);
    reg.close();
  });

  it("serves /api/search, /api/history, /api/triage, /api/triage/mark-read, /api/triage/rebuild over HTTP and matches FixtureStore with zero live fetch calls", async () => {
    const dir = makeTmpDir();
    const codexDir = path.join(dir, "codex");
    const claudeDir = path.join(dir, "claude");
    fs.mkdirSync(path.join(codexDir, "2026", "12", "05"), { recursive: true });
    fs.mkdirSync(claudeDir, { recursive: true });

    const reg = new Registry(":memory:");
    const f = path.join(codexDir, "2026", "12", "05", "http.jsonl");
    fs.writeFileSync(
      f,
      [
        codexMeta("http-1"),
        codexItem("h1", "userMessage", "HTTP search check", "2026-12-05T10:00:01Z"),
        codexItem("h2", "agentMessage", "HTTP reply payload", "2026-12-05T10:00:02Z"),
      ].join("\n") + "\n",
    );
    const indexer = new TranscriptIndexer(reg.transcripts, { codexDir, claudeDir });
    await indexer.scanOnce({ forceQuietSeed: false });

    let refreshes = 0;
    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const handled = await handleTranscriptRoute(
        {
          store: reg.transcripts,
          indexer,
          getAgents: () => [],
          refresh: async () => {
            refreshes++;
          },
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

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as { port: number };
    const base = `http://127.0.0.1:${addr.port}`;

    try {
      const sRes = await fetch(`${base}/api/search?q=HTTP+reply`);
      expect(sRes.status).toBe(200);
      const sJson = (await sRes.json()) as { hits: Array<{ seq: number; sessionId: string }> };
      expect(sJson.hits).toHaveLength(1);
      expect(sJson.hits[0]!.sessionId).toBe("codex:http-1");

      const hRes = await fetch(`${base}/api/history?sessionId=codex:http-1`);
      expect(hRes.status).toBe(200);
      const hJson = (await hRes.json()) as { messages: Array<{ seq: number }>; latestAssistantSeq: number };
      expect(hJson.messages).toHaveLength(2);

      const badCt = await fetch(`${base}/api/triage/mark-read`, { method: "POST", body: "{}" });
      expect(badCt.status).toBe(415);

      const badBody = await fetch(`${base}/api/triage/mark-read`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ items: [] }),
      });
      expect(badBody.status).toBe(400);

      const mrRes = await fetch(`${base}/api/triage/mark-read`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          items: [{ sessionId: "codex:http-1", displayedHighWaterSeq: hJson.latestAssistantSeq, markSeenNew: true }],
        }),
      });
      expect(mrRes.status).toBe(200);
      const mrJson = (await mrRes.json()) as { updated: number; triage: { totalUnread: number; totalNew: number } };
      expect(mrJson.updated).toBe(1);
      expect(mrJson.triage.totalUnread).toBe(0);
      expect(mrJson.triage.totalNew).toBe(0);
      expect(refreshes).toBe(1);

      // Invalid input to store directly throws RegistryError 400
      expect(() => reg.transcripts.markRead([])).toThrow(RegistryError);
    } finally {
      server.close();
      reg.close();
    }

    // FixtureStore parity with zero fetch calls
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const dataset = loadFixtureDataset("default")!;
    const store = new FixtureStore(dataset);
    setRuntimeFixtureForTest({ active: true, error: null, store });

    const triage0 = await readTriage();
    expect(triage0.totalUnread).toBe(1);
    expect(triage0.totalNew).toBe(1);

    const searchEn = await searchTranscripts("docked");
    expect(searchEn.hits).toHaveLength(1);
    const searchKo = await searchTranscripts("배포했습니다");
    expect(searchKo.hits).toHaveLength(1);

    const hist = await readTranscriptHistory("claude:cli-fixture-ui");
    expect(hist.messages).toHaveLength(2);

    const marked = await markTriageRead({
      items: [
        { sessionId: "claude:cli-fixture-ui", displayedHighWaterSeq: hist.latestAssistantSeq, markSeenNew: true },
        { sessionId: "codex:fixture-ord-orch", displayedHighWaterSeq: 4, markSeenNew: true },
      ],
    });
    expect(marked.triage.totalUnread).toBe(0);
    expect(marked.triage.totalNew).toBe(0);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
