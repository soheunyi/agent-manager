// Stopped herdr agents stay visible, keyed by their registry record (session ID), not by their pane.

import { describe, expect, it } from "vitest";
import { Registry, applyRegistry } from "../server/registry.ts";
import { stoppedHerdrView } from "../server/snapshot.ts";
import { mirrorPlan, tokenAdoptions } from "../server/mirror.ts";
import { openTarget, resumeArgs } from "../server/open.ts";
import { buildForest } from "../shared/tree.ts";
import type { AgentView } from "../shared/types.ts";
import { herdrView } from "./helpers.ts";

const T0 = 1_800_000_000_000;

function withTokens(v: AgentView, tokens: Record<string, string>): AgentView {
  return { ...v, herdr: { ...v.herdr!, tokens } };
}

describe("pane labels of an earlier agent", () => {
  it("are not adopted, and the mirror clears them", () => {
    const reg = new Registry(":memory:");
    const orch = herdrView("w1:p1", "claude", "s1");
    const fresh = withTokens(herdrView("w1:p2", "codex", "s9"), { am_id: "old-record", am_role: "executor", am_parent: "w1:p1" });
    const rows = reg.reconcile([orch, fresh], T0, true);
    expect(tokenAdoptions([orch, fresh], rows, new Map())).toEqual([]);
    const views = applyRegistry([orch, fresh], rows);
    expect(mirrorPlan(views, new Map()).get("w1:p2")).toEqual({ am_id: null, am_role: null, am_parent: null });
  });

  it("are adopted when am_id is absent (cleared by the skill) or names this agent", () => {
    const reg = new Registry(":memory:");
    const orch = herdrView("w1:p1", "claude", "s1");
    const worker = herdrView("w1:p2", "codex", "s2");
    const rows = reg.reconcile([orch, worker], T0, true);
    const own = withTokens(worker, { am_id: rows.get(worker.key)!.id, am_role: "executor" });
    expect(tokenAdoptions([orch, own], rows, new Map())).toEqual([{ id: rows.get(worker.key)!.id, patch: { role: "executor" } }]);
  });
});

describe("stopped herdr agents", () => {
  const parent = { ...herdrView("w1:p1", "claude", "sess-parent"), title: "Planner", projects: ["/proj"] };
  const child = { ...herdrView("w1:p2", "codex", "sess-child"), title: "Worker" };

  it("are listed with their last title and folder, and keep their workers below them", () => {
    const reg = new Registry(":memory:");
    const rows = reg.reconcile([parent, child], T0, true);
    const pid = rows.get(parent.key)!.id;
    reg.update(rows.get(child.key)!.id, { parentId: pid }, new Map());
    // The parent exits: herdr lists only the child.
    const rows2 = reg.reconcile([child], T0 + 10, true);
    const stoppedRows = reg.recentlyStoppedHerdr(T0);
    expect(stoppedRows.map((r) => [r.id, r.title, r.cwd])).toEqual([[pid, "Planner", "/proj"]]);
    const stopped = stoppedRows.map(stoppedHerdrView);
    for (const [i, v] of stopped.entries()) rows2.set(v.key, stoppedRows[i]!);
    const views = applyRegistry([child, ...stopped], rows2);
    expect(views[1]).toMatchObject({ status: "stopped", title: "Planner", stopped: { paneId: "w1:p1", agentSession: "sess-parent" } });
    const [root] = buildForest(views);
    expect(root!.agent.title).toBe("Planner");
    expect(root!.children.map((c) => c.agent.title)).toEqual(["Worker"]);
  });

  it("come back as the same record when the same session runs again, in any pane", () => {
    const reg = new Registry(":memory:");
    const id = reg.reconcile([parent], T0, true).get(parent.key)!.id;
    reg.reconcile([], T0 + 10, true);
    const moved = { ...herdrView("w3:p7", "claude", "sess-parent"), title: "Planner" };
    expect(reg.reconcile([moved], T0 + 20, true).get(moved.key)!.id).toBe(id);
    expect(reg.recentlyStoppedHerdr(T0)).toEqual([]);
  });

  it("open by resuming the session, or by focusing the old pane when there is no session ID", () => {
    const reg = new Registry(":memory:");
    const noSession = herdrView("w1:p5", "codex");
    const rows = reg.reconcile([parent, noSession], T0, true);
    reg.reconcile([], T0 + 10, true);
    const [a, b] = reg.recentlyStoppedHerdr(T0).map(stoppedHerdrView).sort((x, y) => x.kind.localeCompare(y.kind));
    expect(openTarget(a!, new Map())).toMatchObject({ kind: "resume", agentKind: "claude", args: ["--resume", "sess-parent"], paneId: "w1:p1" });
    expect(openTarget(b!, new Map())).toMatchObject({ kind: "resume", agentKind: "codex", args: null, paneId: "w1:p5" });
    expect(rows.size).toBe(2);
  });
});

describe("resumeArgs", () => {
  it("knows claude, codex and agy, and refuses odd session IDs", () => {
    expect(resumeArgs("claude", "abc-1")).toEqual(["--resume", "abc-1"]);
    expect(resumeArgs("codex", "019a")).toEqual(["resume", "019a"]);
    expect(resumeArgs("agy", "c1")).toEqual(["--conversation", "c1"]);
    expect(resumeArgs("pi", "x")).toBeNull();
    expect(resumeArgs("claude", "x; rm -rf ~")).toBeNull();
  });
});

describe("mainWorkspace", () => {
  it("picks the workspace where most live herdr agents of the workstream run", async () => {
    const { mainWorkspace } = await import("../server/open.ts");
    const inWs = (pane: string, ws: string) => ({ ...herdrView(pane, "codex"), herdr: { ...herdrView(pane, "codex").herdr!, workspaceId: ws } });
    expect(mainWorkspace([inWs("w6:p1", "w6"), inWs("w6:p2", "w6"), inWs("w7:p1", "w7")])).toBe("w6");
    expect(mainWorkspace([])).toBeNull();
  });
});
