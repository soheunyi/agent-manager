// Regression tests for the Codex review of the idea-map work (2026-12-01).

import { describe, expect, it } from "vitest";
import { Registry } from "../server/registry.ts";
import { dropSuperseded, nearestWorkstream, workstreamMembers } from "../shared/following.ts";
import type { AgentView, WorkstreamView } from "../shared/types.ts";
import { herdrView, view } from "./helpers.ts";

const T0 = 1_800_000_000_000;
const app = (id: string) => view({ key: `codex-app:${id}`, source: "codex-app", app: { id, model: null } });

describe("review fixes", () => {
  it("1: Accept refuses when the proposal changed since the page showed it", () => {
    const reg = new Registry(":memory:");
    const a = reg.reconcile([app("m")], T0, true).get("codex-app:m")!.id;
    const ws = reg.createWorkstream("w", a, T0);
    const idea = reg.addIdea(ws.id, "x", "", "user", false);
    reg.proposeIdeaStatus(idea.id, "dropped", "orch");
    expect(() => reg.resolveIdea(idea.id, true, T0, "done")).toThrow(/changed/);
    expect(reg.getIdea(idea.id)!.status).toBe("open");
  });

  it("2: a thread of workstream B nested under A's Main counts for B, with what is below it", () => {
    const mainA = { ...app("a"), id: "A" };
    const mainB = { ...app("b"), id: "B", parentKey: mainA.key };
    const orchB = { ...herdrView("w1:p1", "claude"), id: "OB", role: "orchestrator" as const, parentKey: mainB.key };
    const agents: AgentView[] = [mainA, mainB, orchB];
    const wss: WorkstreamView[] = [
      { id: "wa", name: "A", mainId: "A", threadIds: ["A"] },
      { id: "wb", name: "B", mainId: "B", threadIds: ["B"] },
    ];
    expect(nearestWorkstream(orchB, agents, wss)?.id).toBe("wb");
    expect(workstreamMembers(agents, wss, "wa").map((a) => a.id)).toEqual(["A"]);
  });

  it("5 and 11: a user link to another workstream's idea, or to a root, changes nothing", () => {
    const reg = new Registry(":memory:");
    const rows = reg.reconcile([app("a"), app("b")], T0, true);
    const [a, b] = [rows.get("codex-app:a")!.id, rows.get("codex-app:b")!.id];
    const wa = reg.createWorkstream("A", a, T0);
    reg.createWorkstream("B", b, T0);
    const idea = reg.addIdea(wa.id, "x", "", "user", false);
    expect(() => reg.setAgentIdea(b, idea.id, "user")).toThrow(/belongs to the workstream "B"/);
    expect(() => reg.update(b, { role: "reviewer", ideaId: wa.id }, new Map())).toThrow(/Main/);
    expect(reg.get(b)!.role).toBe("unassigned");
  });

  it("10: a stopped workstream thread is never hidden as replaced", () => {
    const live = { ...herdrView("w6:p1", "claude"), parentKey: "ui" };
    const stoppedMain = view({ key: "s", id: "MAIN", source: "herdr", status: "stopped", parentKey: "ui", stopped: { paneId: "w6:p1", agentSession: null, stoppedAt: 1 } });
    expect(dropSuperseded([live, stoppedMain], new Set(["MAIN"])).map((x) => x.key)).toEqual([live.key, "s"]);
    expect(dropSuperseded([live, stoppedMain]).map((x) => x.key)).toEqual([live.key]);
  });
});
