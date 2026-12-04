// Push side of orchestrator health: batching, orchestrator watch, resume commands, notice text, manager messages.

import { describe, expect, it, vi } from "vitest";
import {
  batchEvents,
  healthReport,
  noticeText,
  orchestratorChanges,
  resumeCommand,
  safeResumeSession,
  BATCH_MS,
  type Batch,
  type OrchMemo,
  type WorkerEvent,
} from "../server/health.ts";
import { Registry } from "../server/registry.ts";
import { managerMessage, type ActionContext } from "../server/actions.ts";
import type { AgentStatus, AgentView, WorkstreamView } from "../shared/types.ts";
import { herdrView, view } from "./helpers.ts";

const ev = (ref: string, kind: WorkerEvent["kind"]): WorkerEvent => ({ ref, label: null, idea: null, kind, status: kind === "finished" ? "idle" : kind });
const fresh = (...entries: [string, WorkerEvent[]][]) => new Map(entries);

describe("batchEvents", () => {
  it("holds finished events until the window has passed since the first one", () => {
    let r = batchEvents(new Map(), fresh(["W", [ev("a", "finished")]]), 0);
    expect(r.ready.size).toBe(0);
    r = batchEvents(r.batch, fresh(["W", [ev("b", "finished")]]), 20_000);
    expect(r.ready.size).toBe(0);
    r = batchEvents(r.batch, new Map(), BATCH_MS - 1);
    expect(r.ready.size).toBe(0);
    r = batchEvents(r.batch, new Map(), BATCH_MS);
    expect(r.ready.get("W")?.map((e) => e.ref)).toEqual(["a", "b"]);
    expect(r.batch.size).toBe(0);
  });

  it("honours a custom window", () => {
    let r = batchEvents(new Map(), fresh(["W", [ev("a", "finished")]]), 100, 1000);
    expect(r.ready.size).toBe(0);
    r = batchEvents(r.batch, new Map(), 1099, 1000);
    expect(r.ready.size).toBe(0);
    r = batchEvents(r.batch, new Map(), 1100, 1000);
    expect(r.ready.get("W")).toHaveLength(1);
  });

  it("flushes at once on a blocked or stopped event, with pending finished events", () => {
    const first = batchEvents(new Map(), fresh(["W", [ev("a", "finished")]]), 0);
    for (const kind of ["blocked", "stopped"] as const) {
      const r = batchEvents(first.batch, fresh(["W", [ev("b", kind)]]), 5);
      expect(r.ready.get("W")?.map((e) => `${e.ref}:${e.kind}`)).toEqual(["a:finished", `b:${kind}`]);
      expect(r.batch.size).toBe(0);
    }
  });

  it("flushes a blocked event that arrives alone", () => {
    const r = batchEvents(new Map(), fresh(["W", [ev("a", "blocked")]]), 0);
    expect(r.ready.get("W")).toHaveLength(1);
  });

  it("batches workstreams separately", () => {
    let r = batchEvents(new Map(), fresh(["W1", [ev("a", "finished")]]), 0);
    r = batchEvents(r.batch, fresh(["W2", [ev("b", "finished")]]), 20_000);
    r = batchEvents(r.batch, fresh(["W2", [ev("c", "blocked")]]), 25_000);
    expect([...r.ready.keys()]).toEqual(["W2"]);
    expect([...r.batch.keys()]).toEqual(["W1"]);
    r = batchEvents(r.batch, new Map(), BATCH_MS);
    expect([...r.ready.keys()]).toEqual(["W1"]);
  });

  it("returns nothing for an empty map, and does not change its input", () => {
    expect(batchEvents(new Map(), new Map(), 1e9).ready.size).toBe(0);
    const input: Batch = new Map([["W", { since: 0, events: [ev("a", "finished")] }]]);
    batchEvents(input, fresh(["W", [ev("b", "finished")]]), 1);
    expect(input.get("W")!.events).toHaveLength(1);
  });
});

describe("orchestratorChanges", () => {
  const wsv: WorkstreamView = { id: "W", name: "am", mainId: null, threadIds: [], orchestratorId: "O" };
  const orch = (status: AgentStatus, stopped = false): AgentView => {
    const base = { ...herdrView("w8:p1", "claude", "sess"), id: "O", status };
    if (!stopped) return base;
    const { herdr: _h, ...rest } = base;
    return { ...rest, status: "stopped", stopped: { paneId: "w8:p1", agentSession: "sess", stoppedAt: 0 } };
  };
  function run(steps: [number, AgentView][]) {
    let memo = new Map<string, OrchMemo>();
    return steps.map(([t, a]) => {
      const r = orchestratorChanges(memo, [a], [wsv], t, 4000);
      memo = r.memo;
      return r.events.map((e) => (e.kind === "stopped" ? `stopped:${e.revive}` : e.kind));
    });
  }

  it("is silent on first sight, even when blocked", () => {
    expect(run([[0, orch("blocked")], [9000, orch("blocked")]])).toEqual([[], []]);
  });

  it("tells a blocked episode once, after it has held for settleMs", () => {
    expect(run([[0, orch("working")], [10, orch("blocked")], [3000, orch("blocked")], [5000, orch("blocked")], [9000, orch("blocked")]])).toEqual([
      [],
      [],
      [],
      ["blocked"],
      [],
    ]);
  });

  it("ignores a short blocked flicker", () => {
    expect(run([[0, orch("working")], [10, orch("blocked")], [1000, orch("working")], [9000, orch("working")]]).flat()).toEqual([]);
  });

  it("asks for a revive the first time it stops, not the second", () => {
    const out = run([
      [0, orch("working")],
      [10, orch("stopped", true)],
      [5000, orch("stopped", true)],
      [5100, orch("working")],
      [5200, orch("stopped", true)],
      [10000, orch("stopped", true)],
    ]);
    expect(out).toEqual([[], [], ["stopped:true"], [], [], ["stopped:false"]]);
  });

  it("does not count a long stop as working time", () => {
    const out = run([
      [0, orch("working")],
      [10, orch("stopped", true)],
      [5000, orch("stopped", true)],
      [120_000, orch("working")],
      [120_100, orch("stopped", true)],
      [125_000, orch("stopped", true)],
    ]);
    expect(out[5]).toEqual(["stopped:false"]);
  });

  it("gives a new revive after it has worked for over a minute", () => {
    const out = run([
      [0, orch("working")],
      [10, orch("stopped", true)],
      [5000, orch("stopped", true)],
      [6000, orch("working")],
      [70_000, orch("working")],
      [70_100, orch("stopped", true)],
      [75_000, orch("stopped", true)],
    ]);
    expect(out[6]).toEqual(["stopped:true"]);
  });

  it("ignores a workstream without an orchestrator", () => {
    const r = orchestratorChanges(new Map(), [orch("working")], [{ ...wsv, orchestratorId: null }], 0);
    expect(r.memo.size).toBe(0);
    expect(r.events).toEqual([]);
  });
});

describe("resume session and command", () => {
  const stoppedView = (kind: string, session: string | null, title = "t"): AgentView => {
    const { herdr: _h, ...rest } = herdrView("w1:p1", kind);
    return { ...rest, title, stopped: { paneId: "w1:p1", agentSession: session, stoppedAt: 0 } };
  };

  it("claude returns its session and a resume command", () => {
    const a = stoppedView("claude", "abc-123");
    expect(safeResumeSession(a, new Map())).toBe("abc-123");
    expect(resumeCommand(a, new Map())).toBe("claude --resume abc-123");
  });

  it("codex needs the thread name to match the title without the folder suffix", () => {
    const a = stoppedView("codex", "sid1", "My thread | agent_manager");
    expect(safeResumeSession(a, new Map([["sid1", "My thread"]]))).toBe("sid1");
    expect(resumeCommand(a, new Map([["sid1", "My thread"]]))).toBe("codex resume sid1");
    expect(safeResumeSession(a, new Map([["sid1", "Other thread"]]))).toBeNull();
    expect(safeResumeSession(a, new Map())).toBeNull();
    expect(resumeCommand(a, new Map())).toBeNull();
  });

  it("returns null without a session, and no command for an invalid session id", () => {
    expect(safeResumeSession(stoppedView("claude", null), new Map())).toBeNull();
    expect(resumeCommand(stoppedView("claude", null), new Map())).toBeNull();
    expect(safeResumeSession(herdrView("w1:p1", "claude", "live"), new Map())).toBeNull();
    const bad = stoppedView("claude", "bad id");
    expect(safeResumeSession(bad, new Map())).toBe("bad id");
    expect(resumeCommand(bad, new Map())).toBeNull();
  });
});

describe("noticeText", () => {
  it("includes the tail of a finished worker's pane", () => {
    const e = ev("w8:p4", "finished");
    const text = noticeText([e], new Map([["w8:p4", "all done: 3 files changed\n\n"]]));
    expect(text).toContain("all done: 3 files changed");
    expect(text).toMatch(/Last 40 lines/);
    expect(text).not.toMatch(/herdr agent read/);
  });

  it("says only the user answers approvals when blocked", () => {
    const text = noticeText([ev("w8:p4", "blocked")]);
    expect(text).toMatch(/Only the user answers approvals/);
    expect(text).toMatch(/Do not answer it/);
  });

  it("mentions op:\"health\" when stopped", () => {
    expect(noticeText([ev("w8:p4", "stopped")])).toContain('op:"health"');
  });
});

describe("healthReport resume", () => {
  it("gives a stopped worker its resume command in the report and the problem", () => {
    const wsv: WorkstreamView = { id: "W", name: "am", mainId: null, threadIds: [], orchestratorId: "O" };
    const orch = { ...herdrView("w8:p1", "codex"), id: "O" };
    const { herdr: _h, ...rest } = herdrView("w8:p4", "codex");
    const w: AgentView = {
      ...rest,
      id: "X",
      ideaId: "W",
      ideaLabel: "builder-1",
      title: "Build it | agent_manager",
      status: "stopped",
      stopped: { paneId: "w8:p4", agentSession: "sid9", stoppedAt: 0 },
    };
    const r = healthReport(
      { ws: wsv, agents: [orch, w], workstreams: [wsv], ideas: [], now: 0, oldestQueued: new Map(), errors: [] },
      new Map([["sid9", "Build it"]]),
    );
    expect(r.workers).toMatchObject([{ ref: "w8:p4", status: "stopped", resume: "codex resume sid9" }]);
    const p = r.problems.find((x) => x.kind === "worker-stopped");
    expect(p?.detail).toContain("codex resume sid9");
  });
});

describe("managerMessage", () => {
  it("queues a message from null to a desktop-app thread", async () => {
    const reg = new Registry(":memory:");
    const app = view({ key: "claude-app:m", source: "claude-app", app: { id: "local_m", model: null, cliSessionId: "cli1" } });
    const rows = reg.reconcile([app], 0, true);
    const agent = { ...app, id: rows.get(app.key)!.id };
    const sendClaudeNotice = vi.fn(async () => undefined);
    const prompt = vi.fn(async () => undefined);
    const ctx: ActionContext = { registry: reg, agents: [agent], parentOf: new Map(), prompt, now: () => 42, sendClaudeNotice };
    const res = await managerMessage(ctx, agent, "a worker is blocked");
    expect(res).toMatchObject({ outcome: "queued", from_agent_id: null, to_agent_id: agent.id, via: "am", text: "a worker is blocked", sent_at: 42 });
    expect(res.claudeNotice).toBe("written");
    expect(sendClaudeNotice).toHaveBeenCalledWith("local_m", "cli1", res.id);
    expect(prompt).not.toHaveBeenCalled();
    expect(reg.messagesTo(agent.id)).toMatchObject([{ from_agent_id: null, outcome: "queued" }]);
  });
});
