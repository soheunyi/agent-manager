// Push side of coordinator health: batching, coordinator watch, resume commands, notice text, manager messages.

import { describe, expect, it, vi } from "vitest";
import {
  healthReport,
  noticeText,
  resumeCommand,
  safeResumeSession,
  type WorkerEvent,
} from "../server/health.ts";
import { Registry } from "../server/registry.ts";
import { managerMessage, type ActionContext } from "../server/actions.ts";
import type { AgentStatus, AgentView, WorkstreamView } from "../shared/types.ts";
import { herdrView, view } from "./helpers.ts";

const ev = (ref: string, kind: WorkerEvent["kind"]): WorkerEvent => ({ ref, label: null, idea: null, kind, status: kind === "finished" ? "idle" : kind });
const fresh = (...entries: [string, WorkerEvent[]][]) => new Map(entries);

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

});

describe("healthReport resume", () => {
  it("gives a stopped worker its resume command in the report and the problem", () => {
    const wsv: WorkstreamView = { id: "W", name: "am", mainId: null, threadIds: [], coordinatorId: "O" };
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
