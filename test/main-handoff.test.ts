// Unit tests for 1-click Main handoff generation (server/mainHandoff.ts).

import { describe, expect, it } from "vitest";
import { buildMainHandoff } from "../server/mainHandoff.ts";
import type { IdeaView, TodoView } from "../shared/types.ts";

describe("buildMainHandoff", () => {
  it("includes workstream state, active ideas, open todos, live workers, and recent Main turns", () => {
    const ideas: IdeaView[] = [
      {
        id: "idea-1",
        workstreamId: "ws-1",
        parentId: "ws-1",
        name: "Auto rotate coordinator",
        description: "Recycle idle panes above 150K tokens",
        status: "active",
        pending: null,
        latestFinding: { text: "Prototype passes unit tests.", at: 1000, by: "orch" },
        rationale: null,
        pendingReason: null,
        proposedBy: null,
        proposedAt: null,
        hasPlan: false,
      },
      {
        id: "idea-2",
        workstreamId: "ws-1",
        parentId: "ws-1",
        name: "Old dropped idea",
        description: "Ignore me",
        status: "dropped",
        pending: null,
        latestFinding: null,
        rationale: null,
        pendingReason: null,
        proposedBy: null,
        proposedAt: null,
        hasPlan: false,
      },
    ];
    const todos: TodoView[] = [
      {
        id: "t-1",
        workstreamId: "ws-1",
        ownerId: "ws-1",
        ownerKind: "workstream",
        body: "Open PR for session rotation",
        completed: false,
        position: 0,
        revision: 1,
        createdAt: 100,
        updatedAt: 100,
      },
      {
        id: "t-2",
        workstreamId: "ws-1",
        ownerId: "ws-1",
        ownerKind: "workstream",
        body: "Already finished todo",
        completed: true,
        position: 1,
        revision: 1,
        createdAt: 100,
        updatedAt: 100,
      },
    ];

    const res = buildMainHandoff({
      workstream: { id: "ws-1", name: "Agent Manager" },
      main: { title: "Main chat", source: "claude-app", task: { text: "Reduce token burn", at: 100, by: "agent" } },
      rootFinding: { text: "PR #52 merged.", at: 200, by: "orch" },
      ideas,
      todos,
      workers: [{ ref: "w8:p3", label: "reviewer", status: "working", ideaName: "Auto rotate coordinator", task: "Check edge cases" }],
      recentTurns: [
        { role: "user", body: "Let's focus on rotating bloated sessions.", at: 300 },
        { role: "assistant", body: "Built Phase 1 + 2 with automatic rotation and 1-click Main handoff.", at: 400 },
      ],
      now: 500,
    });

    expect(res.workstreamId).toBe("ws-1");
    expect(res.turnCount).toBe(2);
    expect(res.handoff).toContain("# Main Handoff: Agent Manager");
    expect(res.handoff).toContain("Previous Main: Main chat (claude-app)");
    expect(res.handoff).not.toContain("Coordinator: orch-agent-manager (w8:p1) [idle]");
    expect(res.handoff).toContain("Auto rotate coordinator");
    expect(res.handoff).not.toContain("Old dropped idea");
    expect(res.handoff).toContain("- [ ] Open PR for session rotation");
    expect(res.handoff).not.toContain("Already finished todo");
    expect(res.handoff).toContain("`w8:p3` reviewer (working)");
    expect(res.handoff).toContain("**User:** Let's focus on rotating bloated sessions.");
    expect(res.handoff).toContain("**Assistant:** Built Phase 1 + 2");
  });

  it("includes transcriptNote cleanly when no transcript turns are available (e.g. Antigravity)", () => {
    const res = buildMainHandoff({
      workstream: { id: "ws-2", name: "Research" },
      main: { title: "Agy Main", source: "agy-app" },
      rootFinding: null,
      ideas: [],
      todos: [],
      workers: [],
      recentTurns: [],
      transcriptNote: "Antigravity chats are metadata-only.",
      now: 900,
    });
    expect(res.turnCount).toBe(0);
    expect(res.handoff).toContain("Antigravity chats are metadata-only.");
    expect(res.handoff).toContain("## Next Step");
  });

  it("reports truncated live workers when more than 8 are active", () => {
    const workers = Array.from({ length: 10 }, (_, idx) => ({
      ref: `w8:p${idx + 1}`,
      label: `worker-${idx + 1}`,
      status: "working",
      ideaName: null,
      task: null,
    }));
    const res = buildMainHandoff({
      workstream: { id: "ws-3", name: "Busy" },
      main: null,
      rootFinding: null,
      ideas: [],
      todos: [],
      workers,
      recentTurns: [],
      now: 1000,
    });
    expect(res.handoff).toContain("`w8:p8` worker-8 (working)");
    expect(res.handoff).not.toContain("`w8:p9` worker-9 (working)");
    expect(res.handoff).toContain("- (+2 more live workers)");
  });
});
