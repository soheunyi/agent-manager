// The line on a card of the Agents map tells when the agent was last active. Only its own chat and workers count, and no
// time is made up.
import { describe, expect, it } from "vitest";
import { placeIndex } from "../shared/places.ts";
import type { AgentView, IdeaView, WorkstreamView } from "../shared/types.ts";
import { ideaLine } from "../web/src/overview/model.ts";
import { view } from "./helpers.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const NOW = new Date(2026, 5, 10, 14, 0).getTime();

const idea: IdeaView = {
  id: "i-audit", workstreamId: "ws", parentId: null, name: "Audit", description: "", status: "active", pending: null,
  // Newer than any activity below, so a line that used it would show.
  latestFinding: { text: "Found", at: NOW - MIN, by: "chat" },
  rationale: null, pendingReason: null, proposedBy: null, proposedAt: null, hasPlan: false,
};
const project = (id: string, mainId: string, threadIds: string[]): WorkstreamView => ({ id, name: id, mainId, threadIds });
const projects = [project("ws", "main", ["main", "chat"]), project("other", "other-main", ["other-main", "elsewhere"])];

const agent = (id: string, ago: number | null, more: Partial<AgentView> = {}): AgentView =>
  view({ id, key: `claude-app:${id}`, source: "claude-app", kind: "claude", ideaId: idea.id, lastActivityAt: ago === null ? null : NOW - ago, ...more });
const worker = (id: string, ago: number | null, more: Partial<AgentView> = {}): AgentView =>
  agent(id, ago, { key: `herdr:${id}`, source: "herdr", kind: "codex", dispatch: { by: "server", at: NOW - 2 * MIN, task: "Check" }, ...more });
const line = (agents: AgentView[], of: IdeaView = idea) => ideaLine(of, agents, "main", NOW, placeIndex(agents, projects, [of]));

describe("the activity line of an agent's card", () => {
  it("shows the newest activity of the connected chat and its workers, not of the last finding", () => {
    expect(line([agent("chat", 3 * HOUR)])).toBe("Last active 3 h ago");
    expect(line([agent("chat", 3 * HOUR), worker("w", 20 * MIN)])).toBe("Last active 20 min ago");
    expect(line([agent("chat", 5 * MIN), worker("w", 20 * MIN)])).toBe("Last active 5 min ago");
  });

  const stopped = { paneId: "w1:p1", agentSession: null } as AgentView["stopped"];
  const native: Partial<AgentView> = { source: "claude-subagent", parentKey: "claude-app:chat", parentSource: "claude-subagent" };
  it.each<[string, AgentView]>([
    ["Main", agent("main", MIN)],
    ["a chat of another project", agent("elsewhere", MIN)],
    ["a chat that was connected before", agent("former", MIN)],
    ["a chat that is connected to another agent", agent("chat-2", MIN, { ideaId: "i-other" })],
    ["a helper that an app started for itself", agent("helper", MIN, native)],
    ["a stopped helper with a task", worker("helper-2", MIN, { ...native, stopped })],
    ["a stopped worker", worker("gone", MIN, { stopped })],
    ["a stopped worker without a time", worker("gone-2", null, { stopped })],
  ])("does not count %s", (_who, extra) => {
    expect(line([agent("chat", 3 * HOUR), extra])).toBe("Last active 3 h ago");
    // Alone, it must not look like a chat or worker that is there.
    expect(line([extra])).toBeNull();
  });

  it("makes up no time from a dispatch, a first sight or a finding", () => {
    expect(line([worker("w", null, { firstSeenAt: NOW - MIN })])).toBe("No activity time");
    expect(line([agent("chat", null, { firstSeenAt: NOW - MIN })])).toBe("No activity time");
    expect(line([])).toBeNull();
  });

  it("keeps the line of a proposal", () => {
    expect(line([agent("chat", MIN)], { ...idea, pending: "new", proposedBy: "main" })).toBe("Proposed by Main");
  });
});
