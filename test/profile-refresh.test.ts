import { describe, expect, it } from "vitest";
import { analyzeSseStream, diffJsonValues, parseSseFrames, PhaseProfiler } from "../scripts/profile-refresh.ts";

describe("profile-refresh SSE analysis helpers", () => {
  it("parses valid SSE data frames and ignores comments and partial trailing lines", () => {
    const raw = [
      ": keepalive",
      `data: ${JSON.stringify({ generatedAt: 1, agents: [{ key: "a:1", status: "idle" }] })}`,
      "",
      `data: ${JSON.stringify({ generatedAt: 2, agents: [{ key: "a:1", status: "working" }] })}`,
      "",
      "data: {\"generatedAt\":3",
    ].join("\n");

    const frames = parseSseFrames(raw);
    expect(frames).toHaveLength(2);
    expect(frames[0]!.index).toBe(0);
    expect(frames[1]!.index).toBe(1);
    expect(frames[0]!.bytes).toBeGreaterThan(0);
  });

  it("diffs arrays of keyed objects by key and reports only changed leaf paths", () => {
    const prev = {
      generatedAt: 1000,
      agents: [
        { key: "codex-app:1", status: "active", lastActivityAt: 100 },
        { key: "claude-app:2", status: "idle", lastActivityAt: 200 },
      ],
      usage: [{ provider: "codex", updatedAt: 500, stale: false }],
    };
    const next = {
      generatedAt: 6000,
      agents: [
        { key: "claude-app:2", status: "idle", lastActivityAt: 200 },
        { key: "codex-app:1", status: "active", lastActivityAt: 150 },
      ],
      usage: [{ provider: "codex", updatedAt: 550, stale: false }],
    };

    const changed = diffJsonValues(prev, next);
    expect(changed).toEqual([
      "generatedAt",
      "agents[codex-app:1].lastActivityAt",
      "usage[codex].updatedAt",
    ]);
  });

  it("separates initial frame bytes from steady-state bytes and tracks triageOmitted", () => {
    const f0 = { generatedAt: 100, agents: [{ key: "a:1", lastActivityAt: 10 }], triage: { revision: "r1" } };
    const f1 = { generatedAt: 200, agents: [{ key: "a:1", lastActivityAt: 20 }], triageOmitted: "r1" };
    const raw = `data: ${JSON.stringify(f0)}\n\ndata: ${JSON.stringify(f1)}\n\n`;

    const analysis = analyzeSseStream(raw);
    expect(analysis.totalFrames).toBe(2);
    expect(analysis.agentCount).toBe(1);
    expect(analysis.initialBytes).toBe(Buffer.byteLength(`data: ${JSON.stringify(f0)}\n\n`, "utf8"));
    expect(analysis.steadyStateFrames).toBe(1);
    expect(analysis.steadyStateBytes).toBe(Buffer.byteLength(`data: ${JSON.stringify(f1)}\n\n`, "utf8"));
    expect(analysis.totalBytes).toBe(analysis.initialBytes + analysis.steadyStateBytes);
    expect(analysis.diffs).toHaveLength(1);
    expect(analysis.diffs[0]!.triageOmitted).toBe(true);
    expect(analysis.diffs[0]!.changedPaths).toContain("agents[a:1].lastActivityAt");
  });

  it("accumulates phase timings in PhaseProfiler", async () => {
    const profiler = new PhaseProfiler();
    const res = await profiler.measure("phase.a", () => 42);
    await profiler.measure("phase.a", async () => {
      await new Promise((r) => setTimeout(r, 2));
    });
    expect(res).toBe(42);
    const summary = profiler.summary();
    expect(summary["phase.a"]!.calls).toBe(2);
    expect(summary["phase.a"]!.wallMs).toBeGreaterThanOrEqual(0);
    expect(summary["phase.a"]!.avgWallMs).toBeCloseTo(summary["phase.a"]!.wallMs / 2, 5);
  });
});
