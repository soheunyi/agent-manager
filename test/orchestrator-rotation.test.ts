// Unit tests for automatic/manual orchestrator rotation:
// tail token parsing (Codex & Claude), idle/cooldown/pending-notice gating, wake/age/token triggers,
// tracker lifecycle, and zero-LLM-cost SQLite handoff formatting.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildOrchestratorHandoff,
  DEFAULT_ROTATE_AGE_MS,
  DEFAULT_ROTATE_CONTEXT_TOKENS,
  DEFAULT_ROTATE_COOLDOWN_MS,
  DEFAULT_ROTATE_MIN_WAKES_FOR_AGE,
  DEFAULT_ROTATE_WAKES,
  loadOrchestratorRotationConfig,
  OrchestratorRotationTracker,
  parseClaudeTailTokens,
  parseCodexTailTokens,
  readClaudeContextTokens,
  readCodexContextTokens,
  readOrchestratorContextTokens,
  shouldRotateOrchestrator,
  type OrchestratorRotationConfig,
} from "../server/orchestratorRotation.ts";
import type { IdeaView } from "../shared/types.ts";

const tmpDirs: string[] = [];
function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-orch-rotate-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const d = tmpDirs.pop()!;
    fs.rmSync(d, { recursive: true, force: true });
  }
});

const DEFAULT_CFG: OrchestratorRotationConfig = {
  enabled: true,
  maxContextTokens: DEFAULT_ROTATE_CONTEXT_TOKENS,
  maxWakes: DEFAULT_ROTATE_WAKES,
  maxAgeMs: DEFAULT_ROTATE_AGE_MS,
  minWakesForAge: DEFAULT_ROTATE_MIN_WAKES_FOR_AGE,
  cooldownMs: DEFAULT_ROTATE_COOLDOWN_MS,
};

describe("loadOrchestratorRotationConfig", () => {
  it("uses sensible defaults when env vars are unset", () => {
    expect(loadOrchestratorRotationConfig({})).toEqual(DEFAULT_CFG);
  });

  it("respects env overrides and disable flag", () => {
    const cfg = loadOrchestratorRotationConfig({
      AM_ORCH_AUTO_ROTATE: "0",
      AM_ORCH_ROTATE_TOKENS: "120000",
      AM_ORCH_ROTATE_WAKES: "35",
      AM_ORCH_ROTATE_AGE_HOURS: "12",
      AM_ORCH_ROTATE_MIN_WAKES_FOR_AGE: "5",
      AM_ORCH_ROTATE_COOLDOWN_MIN: "15",
    });
    expect(cfg).toEqual({
      enabled: false,
      maxContextTokens: 120_000,
      maxWakes: 35,
      maxAgeMs: 12 * 3600_000,
      minWakesForAge: 5,
      cooldownMs: 15 * 60_000,
    });
  });
});

describe("context token tail readers", () => {
  it("parses the latest Codex token_count input_tokens from rollout tail", () => {
    const tail = [
      JSON.stringify({ type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 42_000, total_tokens: 42_500 } } } }),
      "not json at all",
      JSON.stringify({ type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 185_400, total_tokens: 186_000 } } } }),
    ].join("\n");
    expect(parseCodexTailTokens(tail)).toBe(185_400);
  });

  it("parses the latest Claude assistant message usage total context tokens", () => {
    const tail = [
      JSON.stringify({ message: { usage: { input_tokens: 20, cache_read_input_tokens: 40_000, cache_creation_input_tokens: 1_000 } } }),
      JSON.stringify({ message: { usage: { input_tokens: 45, cache_read_input_tokens: 160_000, cache_creation_input_tokens: 2_500 } } }),
    ].join("\n");
    expect(parseClaudeTailTokens(tail)).toBe(162_545);
  });

  it("finds Codex and Claude session files on disk and reads them via readOrchestratorContextTokens", () => {
    const root = makeTmpDir();
    const codexDir = path.join(root, "codex");
    const dayDir = path.join(codexDir, "2026", "12", "06");
    fs.mkdirSync(dayDir, { recursive: true });
    const codexSid = "01a23286-ebfe-7f72-ab2b-9dea4c34efac";
    fs.writeFileSync(
      path.join(dayDir, `rollout-2026-12-06T12-00-00-${codexSid}.jsonl`),
      JSON.stringify({ payload: { type: "token_count", info: { last_token_usage: { input_tokens: 210_000 } } } }) + "\n",
    );

    const claudeDir = path.join(root, "claude");
    const projDir = path.join(claudeDir, "-Users-test-proj");
    fs.mkdirSync(projDir, { recursive: true });
    const claudeSid = "80eee483-0880-4a4b-951b-29f08e9c6ed3";
    fs.writeFileSync(
      path.join(projDir, `${claudeSid}.jsonl`),
      JSON.stringify({ message: { usage: { input_tokens: 10, cache_read_input_tokens: 175_000, cache_creation_input_tokens: 3_000 } } }) + "\n",
    );

    expect(readCodexContextTokens(codexSid, codexDir)).toBe(210_000);
    expect(readClaudeContextTokens(claudeSid, claudeDir)).toBe(178_010);
    expect(
      readOrchestratorContextTokens(
        { kind: "codex", herdr: { paneId: "w1:p1", agentSession: codexSid } },
        { codexSessionsDir: codexDir, claudeProjectsDir: claudeDir },
      ),
    ).toBe(210_000);
    expect(
      readOrchestratorContextTokens(
        { kind: "claude", herdr: { paneId: "w1:p2", agentSession: claudeSid } },
        { codexSessionsDir: codexDir, claudeProjectsDir: claudeDir },
      ),
    ).toBe(178_010);
    expect(
      readOrchestratorContextTokens(
        { kind: "agy", herdr: { paneId: "w1:p3", agentSession: "agy-sid" } },
        { codexSessionsDir: codexDir, claudeProjectsDir: claudeDir },
      ),
    ).toBeNull();
  });
});

describe("shouldRotateOrchestrator", () => {
  const base = {
    enabled: true,
    hasPane: true,
    stopped: false,
    status: "idle" as const,
    contextTokens: 50_000,
    wakeCount: 5,
    ageMs: 2 * 3600_000,
    msSinceLastRotate: null,
    hasPendingNotice: false,
    inFlight: false,
    config: DEFAULT_CFG,
  };

  it("stays quiet when below all thresholds", () => {
    expect(shouldRotateOrchestrator(base).rotate).toBe(false);
  });

  it("triggers when context tokens hit the threshold", () => {
    const res = shouldRotateOrchestrator({ ...base, contextTokens: 150_000 });
    expect(res.rotate).toBe(true);
    expect(res.reason).toContain("150K");
  });

  it("triggers on wake count even when contextTokens is null (agy fallback)", () => {
    const res = shouldRotateOrchestrator({ ...base, contextTokens: null, wakeCount: 50 });
    expect(res.rotate).toBe(true);
    expect(res.reason).toContain("50 wakes");
  });

  it("triggers on age only when minimum wakes are met (no churning idle workstreams)", () => {
    expect(shouldRotateOrchestrator({ ...base, ageMs: 30 * 3600_000, wakeCount: 3 }).rotate).toBe(false);
    const res = shouldRotateOrchestrator({ ...base, ageMs: 30 * 3600_000, wakeCount: 12 });
    expect(res.rotate).toBe(true);
    expect(res.reason).toContain("30h");
  });

  it("refuses to rotate when working, blocked, pending notice, in flight, disabled, or in cooldown", () => {
    const hot = { ...base, contextTokens: 300_000 };
    expect(shouldRotateOrchestrator({ ...hot, status: "working" }).rotate).toBe(false);
    expect(shouldRotateOrchestrator({ ...hot, status: "blocked" }).rotate).toBe(false);
    expect(shouldRotateOrchestrator({ ...hot, hasPendingNotice: true }).rotate).toBe(false);
    expect(shouldRotateOrchestrator({ ...hot, inFlight: true }).rotate).toBe(false);
    expect(shouldRotateOrchestrator({ ...hot, enabled: false }).rotate).toBe(false);
    expect(shouldRotateOrchestrator({ ...hot, msSinceLastRotate: 10 * 60_000 }).rotate).toBe(false);
    expect(shouldRotateOrchestrator({ ...hot, msSinceLastRotate: 31 * 60_000 }).rotate).toBe(true);
  });
});

describe("OrchestratorRotationTracker", () => {
  it("counts wakes per orchestrator, enforces cooldown after rotation, and resets on new orchestrator ID", () => {
    const tracker = new OrchestratorRotationTracker({ ...DEFAULT_CFG, maxWakes: 3, cooldownMs: 30 * 60_000 });
    const t0 = 1_800_000_000_000;
    const orch1 = { id: "orch-1", kind: "agy", herdr: { paneId: "w1:p1" }, status: "idle" as const, stopped: undefined };

    tracker.recordWake("ws-1", "orch-1", t0);
    tracker.recordWake("ws-1", "orch-1", t0 + 1000);
    expect(tracker.evaluate({ wsId: "ws-1", orch: orch1, now: t0 + 2000, hasPendingNotice: false, contextTokens: null }).rotate).toBe(false);

    tracker.recordWake("ws-1", "orch-1", t0 + 3000);
    expect(tracker.evaluate({ wsId: "ws-1", orch: orch1, now: t0 + 4000, hasPendingNotice: false, contextTokens: null }).rotate).toBe(true);

    expect(tracker.beginRotation("ws-1")).toBe(true);
    expect(tracker.beginRotation("ws-1")).toBe(false);
    tracker.endRotation("ws-1", "orch-2", t0 + 5000);

    const orch2 = { ...orch1, id: "orch-2" };
    expect(tracker.wakeCountOf("ws-1", "orch-2")).toBe(0);
    // Even with huge context tokens, cooldown blocks immediate re-rotation.
    expect(tracker.evaluate({ wsId: "ws-1", orch: orch2, now: t0 + 10 * 60_000, hasPendingNotice: false, contextTokens: 500_000 }).rotate).toBe(false);
    expect(tracker.evaluate({ wsId: "ws-1", orch: orch2, now: t0 + 40 * 60_000, hasPendingNotice: false, contextTokens: 500_000 }).rotate).toBe(true);
  });
});

describe("buildOrchestratorHandoff", () => {
  it("renders active/pending ideas, live workers, and recent messages while skipping done/dropped ideas", () => {
    const ideas: IdeaView[] = [
      {
        id: "11111111-1111-1111-1111-111111111111",
        workstreamId: "ws-1",
        parentId: "ws-1",
        name: "Session rotation",
        description: "Rotate bloated panes",
        status: "active",
        pending: null,
        latestFinding: { text: "Tail parser verified on 25MB Codex rollout.", at: 100, by: "orch" },
        rationale: null,
        pendingReason: null,
        proposedBy: null,
        proposedAt: null,
        hasPlan: false,
      },
      {
        id: "22222222-2222-2222-2222-222222222222",
        workstreamId: "ws-1",
        parentId: "ws-1",
        name: "Finished idea",
        description: "Done already",
        status: "done",
        pending: null,
        latestFinding: null,
        rationale: null,
        pendingReason: null,
        proposedBy: null,
        proposedAt: null,
        hasPlan: false,
      },
    ];
    const handoff = buildOrchestratorHandoff({
      workstreamName: "Agent Manager",
      reason: "context reached 160K tokens (limit 150K)",
      rootFinding: { text: "All tests green on main.", at: 100, by: "orch" },
      ideas,
      workers: [{ ref: "w8:p2", label: "impl-worker", status: "working", ideaName: "Session rotation", task: "Run vitest" }],
      recentMessages: [{ from_agent_id: "main-1", to_agent_id: "orch-1", text: "Prioritize Phase 1 + 2.", sent_at: 200 }],
      mainId: "main-1",
    });

    expect(handoff).toContain("context reached 160K tokens");
    expect(handoff).toContain("Session rotation (active)");
    expect(handoff).toContain("Tail parser verified");
    expect(handoff).not.toContain("Finished idea");
    expect(handoff).toContain("w8:p2 (impl-worker, working)");
    expect(handoff).toContain("Main: Prioritize Phase 1 + 2.");
  });
});
