// Search & Triage idea-chat scope: idea chats are each workstream's Main and its linked idea threads.
// Workers carry an ideaId too, so they must stay out of the "ideas" scope.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Registry } from "../server/registry.ts";
import { TranscriptIndexer } from "../server/transcriptIndexer.ts";
import { ideaChatAgentIds, ideaChatAgentKeys, scopeTriageSessions } from "../shared/triage.ts";
import type { AgentView, AttentionTriageSnapshot, SessionAttentionView, WorkstreamView } from "../shared/types.ts";

const tmpDirs: string[] = [];
function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-idea-scope-"));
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

function session(partial: Partial<SessionAttentionView> & Pick<SessionAttentionView, "sessionId" | "agentKey">): SessionAttentionView {
  return {
    coverage: "indexed",
    unreadCount: 0,
    hasNew: false,
    state: "clear",
    latestAssistantSeq: 1,
    humanSeenSeq: 1,
    freshnessAt: null,
    ...partial,
  };
}

function codexMeta(id: string): string {
  return JSON.stringify({ type: "session_meta", timestamp: "2026-12-05T10:00:00Z", payload: { id, cwd: "/tmp/proj" } });
}

function codexItem(id: string, kind: "userMessage" | "agentMessage", text: string, ts: string): string {
  return JSON.stringify({
    type: "event_msg",
    timestamp: ts,
    payload: { type: "item_completed", item: { id, type: kind, content: [{ type: "text", text }] } },
  });
}

const ws: WorkstreamView = {
  id: "ws-1",
  name: "WS",
  mainId: "ag-main",
  threadIds: ["ag-thread"],
  orchestratorId: "ag-orch",
} as WorkstreamView;

const mainAgent = makeAgent({ id: "ag-main", key: "k-main", source: "codex-app", kind: "codex", title: "Main" });
const threadAgent = makeAgent({ id: "ag-thread", key: "k-thread", source: "codex-app", kind: "codex", title: "Idea thread", ideaId: "idea-1" });
const workerAgent = makeAgent({ id: "ag-worker", key: "k-worker", source: "herdr", kind: "codex", title: "Worker", ideaId: "idea-1" });
const orchAgent = makeAgent({ id: "ag-orch", key: "k-orch", source: "herdr", kind: "codex", title: "Orchestrator" });
const agents = [mainAgent, threadAgent, workerAgent, orchAgent];

describe("idea-chat scope helpers", () => {
  it("counts Main and idea threads as idea chats, not workers or the orchestrator", () => {
    expect([...ideaChatAgentIds([ws])].sort()).toEqual(["ag-main", "ag-thread"]);
    expect([...ideaChatAgentKeys(agents, [ws])].sort()).toEqual(["k-main", "k-thread"]);
  });

  it("filters triage sessions, totals and mark-read items to idea chats, and keeps all sessions on 'all'", () => {
    const triage = {
      revision: "r1",
      lastIndexedAt: null,
      indexing: false,
      byAgentKey: {},
      bySessionId: {
        "codex:main": session({ sessionId: "codex:main", agentKey: "k-main", unreadCount: 2, state: "unread", latestAssistantSeq: 7 }),
        "codex:thread": session({ sessionId: "codex:thread", agentKey: "k-thread", hasNew: true, state: "new", latestAssistantSeq: 3 }),
        "codex:worker": session({ sessionId: "codex:worker", agentKey: "k-worker", unreadCount: 5, state: "unread", latestAssistantSeq: 9 }),
        "codex:orphan": session({ sessionId: "codex:orphan", agentKey: null, unreadCount: 1, state: "unread", latestAssistantSeq: 4 }),
      },
      totalUnread: 8,
      totalNew: 1,
    } as unknown as AttentionTriageSnapshot;

    const ideas = scopeTriageSessions(triage, agents, [ws], "ideas");
    expect(ideas.sessions.map((s) => s.sessionId).sort()).toEqual(["codex:main", "codex:thread"]);
    expect(ideas.unreadCount).toBe(2);
    expect(ideas.newCount).toBe(1);
    expect(ideas.markReadItems.map((m) => m.sessionId).sort()).toEqual(["codex:main", "codex:thread"]);

    const all = scopeTriageSessions(triage, agents, [ws], "all");
    expect(all.sessions).toHaveLength(4);
    expect(all.unreadCount).toBe(8);
    expect(all.markReadItems).toHaveLength(4);

    expect(scopeTriageSessions(undefined, agents, [ws], "ideas").sessions).toEqual([]);
  });
});

describe("searchMessages scope", () => {
  it("returns only idea-chat hits with scope 'ideas' and every hit by default", async () => {
    const dir = makeTmpDir();
    const codexDir = path.join(dir, "codex");
    const claudeDir = path.join(dir, "claude");
    fs.mkdirSync(path.join(codexDir, "2026", "12", "05"), { recursive: true });
    fs.mkdirSync(claudeDir, { recursive: true });
    for (const [id, text] of [
      ["thread-main", "Venue shortlist from main"],
      ["thread-worker", "Venue prices from worker"],
    ] as const) {
      fs.writeFileSync(
        path.join(codexDir, "2026", "12", "05", `${id}.jsonl`),
        [codexMeta(id), codexItem(`${id}-1`, "agentMessage", text, "2026-12-05T10:00:01Z")].join("\n") + "\n",
      );
    }

    const reg = new Registry(":memory:");
    const indexer = new TranscriptIndexer(reg.transcripts, { codexDir, claudeDir });
    await indexer.scanOnce();

    const main = makeAgent({ ...mainAgent, key: "codex-app:thread-main", app: { id: "thread-main", model: null } });
    const worker = makeAgent({ ...threadAgent, id: "ag-worker", key: "codex-app:thread-worker", title: "Worker", app: { id: "thread-worker", model: null } });
    const searchAgents = [main, worker];

    const all = reg.transcripts.searchMessages("Venue", searchAgents, { workstreams: [ws] });
    expect(all.hits.map((h) => h.sessionId).sort()).toEqual(["codex:thread-main", "codex:thread-worker"]);

    const scoped = reg.transcripts.searchMessages("Venue", searchAgents, { workstreams: [ws], scope: "ideas" });
    expect(scoped.hits.map((h) => h.sessionId)).toEqual(["codex:thread-main"]);

    const scopedWs = reg.transcripts.searchMessages("Venue", searchAgents, { workstreams: [ws], scope: "ideas", workstreamId: "ws-other" });
    expect(scopedWs.hits).toEqual([]);
    reg.close();
  });
});
