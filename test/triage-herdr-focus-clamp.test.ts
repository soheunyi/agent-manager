// Herdr focus seen time must not change the triage revision on every refresh, and it must keep
// every unseenAssistant, unreadCount, state and status dot result (Architecture Audit task 5).

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Registry } from "../server/registry.ts";
import { slimTriageForWire } from "../server/snapshotWire.ts";
import { TranscriptIndexer } from "../server/transcriptIndexer.ts";
import { clampHerdrSeenAt } from "../server/transcriptStore.ts";
import { resolveAgentDot } from "../shared/statusDot.ts";
import type { AgentStatus, AgentView, AttentionTriageSnapshot, WorkstreamView } from "../shared/types.ts";

const tmpDirs: string[] = [];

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

const KEY = "herdr:pane-main";
const AGENT_ID = "id-herdr-main";
const SID = "codex:herdr-main";
const WORKSTREAMS: WorkstreamView[] = [{ id: "ws", name: "ws", mainId: AGENT_ID, threadIds: [AGENT_ID] }];

const T_USER = Date.parse("2026-12-05T10:00:01Z");
const T_ASSISTANT = Date.parse("2026-12-05T10:00:02Z");
const T_NOW = Date.parse("2026-12-05T12:00:00Z");

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function codexEvent(id: string, kind: "userMessage" | "agentMessage", text: string, at: number): string {
  return JSON.stringify({
    type: "event_msg",
    timestamp: iso(at),
    payload: { type: "item_completed", item: { id, type: kind, content: [{ type: "text", text }] } },
  });
}

function herdrAgent(status: AgentStatus, focused: boolean, agentSession = "herdr-main"): AgentView {
  return {
    id: AGENT_ID,
    key: KEY,
    source: "herdr",
    kind: "codex",
    title: "Herdr Main",
    status,
    projects: [],
    lastActivityAt: null,
    role: "unassigned",
    roleNote: "",
    parentKey: null,
    parentSource: null,
    herdr: { paneId: "pane-main", workspaceId: "w1", tabId: "main", name: "Herdr Main", agentSession, focused },
  };
}

interface Fixture {
  reg: Registry;
  indexer: TranscriptIndexer;
  /** The map that server/main.ts keeps: a focused pane is set to `now` on every refresh. */
  focusedAt: Map<string, number>;
  append: (line: string) => Promise<void>;
  /** Mirrors one server/main.ts refresh: record focus, then compute triage. */
  refresh: (agent: AgentView, now: number) => AttentionTriageSnapshot;
}

async function makeFixture(withSession = true): Promise<Fixture> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-herdr-clamp-"));
  tmpDirs.push(dir);
  const reg = new Registry(path.join(dir, "registry.db"));
  const codexDir = path.join(dir, "codex");
  const claudeDir = path.join(dir, "claude");
  const dayDir = path.join(codexDir, "2026", "12", "05");
  fs.mkdirSync(dayDir, { recursive: true });
  fs.mkdirSync(claudeDir, { recursive: true });
  const file = path.join(dayDir, "rollout-herdr-main.jsonl");
  if (withSession) {
    fs.writeFileSync(
      file,
      [
        JSON.stringify({ type: "session_meta", timestamp: "2026-12-05T10:00:00Z", payload: { id: "herdr-main", cwd: "/tmp/p" } }),
        codexEvent("u1", "userMessage", "hi", T_USER),
        codexEvent("a1", "agentMessage", "ok", T_ASSISTANT),
      ].join("\n") + "\n",
    );
  }
  let indexNow = T_NOW;
  const indexer = new TranscriptIndexer(reg.transcripts, { codexDir, claudeDir, now: () => indexNow });
  await indexer.scanOnce();
  const focusedAt = new Map<string, number>();
  return {
    reg,
    indexer,
    focusedAt,
    append: async (line: string) => {
      fs.appendFileSync(file, `${line}\n`);
      indexNow += 1;
      await indexer.scanOnce();
    },
    refresh: (agent: AgentView, now: number) => {
      if (agent.source === "herdr" && agent.herdr?.focused) focusedAt.set(agent.key, now);
      return reg.transcripts.triageSnapshot([agent], { herdrFocusedAtByAgentKey: focusedAt, now });
    },
  };
}

/** The serialized wire triage that the SSE skip-resend compares (lastIndexedAt excluded). */
function wireContent(triage: AttentionTriageSnapshot): string {
  const { lastIndexedAt: _ignored, ...rest } = slimTriageForWire(triage);
  return JSON.stringify(rest);
}

function dotOf(agent: AgentView, triage: AttentionTriageSnapshot, now: number): string {
  return resolveAgentDot(agent, triage, WORKSTREAMS, now).status;
}

describe("clampHerdrSeenAt", () => {
  it("keeps the unseen comparison and the zero test for any inputs", () => {
    let seed = 7;
    const rand = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % n;
    };
    for (let i = 0; i < 20_000; i++) {
      const latestAssistantAt = rand(3) === 0 ? 0 : rand(1000);
      const latestEventAt = latestAssistantAt + rand(3) * rand(50);
      const others = rand(3) === 0 ? 0 : rand(1200);
      const raw = rand(3) === 0 ? 0 : rand(2000);
      const before = Math.max(others, raw);
      const after = Math.max(others, clampHerdrSeenAt(raw, latestEventAt));
      expect(latestAssistantAt > after).toBe(latestAssistantAt > before);
      expect(after === 0).toBe(before === 0);
      expect(after).toBeLessThanOrEqual(before);
    }
  });

  it("is zero without focus, and caps at the latest event, never below 1", () => {
    expect(clampHerdrSeenAt(0, 500)).toBe(0);
    expect(clampHerdrSeenAt(-1, 500)).toBe(0);
    expect(clampHerdrSeenAt(400, 500)).toBe(400);
    expect(clampHerdrSeenAt(900, 500)).toBe(500);
    expect(clampHerdrSeenAt(900, 0)).toBe(1);
  });
});

describe("triage with Herdr focus", () => {
  it("keeps the revision and the wire triage unchanged while a pane stays focused", async () => {
    const fx = await makeFixture();
    const agent = herdrAgent("done", true);
    const frames = [0, 5_000, 10_000, 30_000, 120_000].map((dt) => fx.refresh(agent, T_NOW + dt));
    const first = frames[0]!;
    for (const t of frames) {
      expect(t.revision).toBe(first.revision);
      expect(wireContent(t)).toBe(wireContent(first));
      expect(t.bySessionId[SID]!.unseenAssistant).toBe(false);
      expect(t.byAgentKey[KEY]!.unseenAssistant).toBe(false);
      // Capped at the newest session event, not the refresh time.
      expect(t.bySessionId[SID]!.effectiveSeenAt).toBe(T_ASSISTANT);
      expect(dotOf(agent, t, T_NOW)).toBe("idle");
    }
  });

  it("keeps the revision unchanged after focus leaves, then marks a later message unseen", async () => {
    const fx = await makeFixture();
    const tLastFocus = T_NOW + 10_000;
    fx.refresh(herdrAgent("done", true), T_NOW);
    const focused = fx.refresh(herdrAgent("done", true), tLastFocus);
    const away1 = fx.refresh(herdrAgent("done", false), tLastFocus + 5_000);
    const away2 = fx.refresh(herdrAgent("done", false), tLastFocus + 60_000);
    expect(away1.revision).toBe(focused.revision);
    expect(away2.revision).toBe(focused.revision);
    expect(away2.bySessionId[SID]!.unseenAssistant).toBe(false);

    const tLater = tLastFocus + 90_000;
    await fx.append(codexEvent("a2", "agentMessage", "later", tLater));
    const agent = herdrAgent("done", false);
    const after = fx.refresh(agent, tLater + 1_000);
    const s = after.bySessionId[SID]!;
    expect(after.revision).not.toBe(away2.revision);
    expect(s.latestAssistantAt).toBe(tLater);
    expect(s.unseenAssistant).toBe(true);
    expect(after.byAgentKey[KEY]!.unseenAssistant).toBe(true);
    // Unread counts come from the read cursor only: the same as with no focus signal at all.
    const noFocus = fx.reg.transcripts.triageSnapshot([agent], { now: tLater + 1_000 }).bySessionId[SID]!;
    expect(s.unreadCount).toBe(noFocus.unreadCount);
    expect(s.state).toBe(noFocus.state);
    expect(s.hasNew).toBe(noFocus.hasNew);
    expect(s.effectiveSeenAt).toBe(tLastFocus);
    expect(dotOf(agent, after, tLater + 1_000)).toBe("done");

    // Focus returns: seen again, and stable across refreshes.
    const back1 = fx.refresh(herdrAgent("done", true), tLater + 2_000);
    const back2 = fx.refresh(herdrAgent("done", true), tLater + 7_000);
    expect(back1.bySessionId[SID]!.unseenAssistant).toBe(false);
    expect(back2.revision).toBe(back1.revision);
    expect(back1.bySessionId[SID]!.effectiveSeenAt).toBe(tLater);
  });

  it("keeps a message seen when it arrived while the pane was focused", async () => {
    const fx = await makeFixture();
    fx.refresh(herdrAgent("done", true), T_NOW);
    const tMsg = T_NOW + 2_000;
    await fx.append(codexEvent("a2", "agentMessage", "while focused", tMsg));
    const focused = fx.refresh(herdrAgent("done", true), T_NOW + 5_000);
    expect(focused.bySessionId[SID]!.unseenAssistant).toBe(false);
    expect(focused.bySessionId[SID]!.effectiveSeenAt).toBe(tMsg);
    const away = fx.refresh(herdrAgent("done", false), T_NOW + 30_000);
    expect(away.bySessionId[SID]!.unseenAssistant).toBe(false);
    expect(away.revision).toBe(focused.revision);
  });

  it("gives the same unseen, unread, state, working and dot results as the uncapped seen time", async () => {
    const statuses: AgentStatus[] = ["done", "working", "idle"];
    const remembered = [0, T_USER - 1_000, T_USER, (T_USER + T_ASSISTANT) / 2, T_ASSISTANT, T_ASSISTANT + 1, T_NOW - 1_000];
    for (const status of statuses) {
      for (const rememberedAt of remembered) {
        for (const focusedNow of [false, true]) {
          const fx = await makeFixture();
          const agent = herdrAgent(status, focusedNow);
          const noFocus = fx.reg.transcripts.triageSnapshot([herdrAgent(status, false)], { now: T_NOW }).bySessionId[SID]!;
          if (rememberedAt > 0) fx.focusedAt.set(KEY, rememberedAt);
          const t = fx.refresh(agent, T_NOW);
          const s = t.bySessionId[SID]!;
          // Rule before the change: the raw remembered/focused time joins the seen signals.
          const raw = Math.max(rememberedAt, focusedNow ? T_NOW : 0);
          const expectedUnseen = status === "idle" ? false : T_ASSISTANT > Math.max(T_USER, raw);
          const label = `${status} remembered=${rememberedAt} focused=${focusedNow}`;
          expect(s.unseenAssistant, label).toBe(expectedUnseen);
          expect(t.byAgentKey[KEY]!.unseenAssistant, label).toBe(expectedUnseen);
          expect(s.unreadCount, label).toBe(noFocus.unreadCount);
          expect(s.state, label).toBe(noFocus.state);
          expect(s.hasNew, label).toBe(noFocus.hasNew);
          expect(s.turnInProgress, label).toBe(status === "working");
          const expectedDot = status === "done" ? (expectedUnseen ? "done" : "idle") : status === "working" ? "working" : "idle";
          expect(dotOf(agent, t, T_NOW), label).toBe(expectedDot);
          expect(s.effectiveSeenAt!, label).toBeLessThanOrEqual(Math.max(T_USER, raw));
          expect(s.effectiveSeenAt!, label).toBeLessThanOrEqual(Math.max(s.latestTurnAt ?? 0, s.freshnessAt ?? 0));
        }
      }
    }
  });

  it("keeps an unmatched Herdr agent entry stable while focused and keeps its done dot rule", async () => {
    const fx = await makeFixture(false);
    const unfocused = herdrAgent("done", false);
    const before = fx.refresh(unfocused, T_NOW);
    expect(before.byAgentKey[KEY]!.coverage).toBe("unmatched");
    expect(before.byAgentKey[KEY]!.unseenAssistant).toBe(true);
    expect(dotOf(unfocused, before, T_NOW)).toBe("done");

    const focused = herdrAgent("done", true);
    const frames = [1_000, 6_000, 11_000].map((dt) => fx.refresh(focused, T_NOW + dt));
    for (const t of frames) {
      expect(t.byAgentKey[KEY]).toEqual(frames[0]!.byAgentKey[KEY]);
      expect(wireContent(t)).toBe(wireContent(frames[0]!));
      expect(t.revision).toBe(frames[0]!.revision);
      expect(t.byAgentKey[KEY]!.unseenAssistant).toBe(false);
      expect(dotOf(focused, t, T_NOW)).toBe("idle");
    }
    const away = fx.refresh(herdrAgent("done", false), T_NOW + 20_000);
    expect(away.byAgentKey[KEY]).toEqual(frames[0]!.byAgentKey[KEY]);
    expect(away.byAgentKey[KEY]!.unseenAssistant).toBe(false);
  });
});
