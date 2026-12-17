import { describe, expect, it } from "vitest";
import { Registry, STATUS_KEEP_MS } from "../server/registry.ts";
import { resolveParentToken, tokenAdoptions } from "../server/mirror.ts";
import { herdrAgentToView } from "../server/snapshot.ts";
import { herdrTerminalApp, openTarget } from "../server/open.ts";
import type { AgentView } from "../shared/types.ts";
import { herdrView, view } from "./helpers.ts";

const T0 = 1_800_000_000_000;

function withTokens(v: AgentView, tokens: Record<string, string>): AgentView {
  return { ...v, herdr: { ...v.herdr!, tokens } };
}

describe("Registry.recordStatuses", () => {
  it("adds a row only when the status changes", () => {
    const reg = new Registry(":memory:");
    expect(reg.recordStatuses([{ id: "a", status: "idle" }], T0)).toBe(1);
    expect(reg.recordStatuses([{ id: "a", status: "idle" }], T0 + 1)).toBe(0);
    expect(reg.recordStatuses([{ id: "a", status: "working" }], T0 + 2)).toBe(1);
    expect(reg.statusHistory("a").map((r) => [r.status, r.at])).toEqual([
      ["idle", T0],
      ["working", T0 + 2],
    ]);
  });

  it("skips views without a registry id", () => {
    const reg = new Registry(":memory:");
    expect(reg.recordStatuses([{ id: "", status: "idle" }], T0)).toBe(0);
  });

  it("deletes rows older than the keep window", () => {
    const reg = new Registry(":memory:");
    reg.recordStatuses([{ id: "a", status: "idle" }], T0);
    reg.recordStatuses([{ id: "a", status: "working" }], T0 + STATUS_KEEP_MS + 1);
    expect(reg.statusHistory("a").map((r) => r.status)).toEqual(["working"]);
  });
});

describe("herdr pane tokens", () => {
  it("keeps only the manager's am_* tokens from agent.list", () => {
    const v = herdrAgentToView({
      pane_id: "w1:p1",
      workspace_id: "w1",
      tab_id: "w1:t1",
      agent: "claude",
      agent_status: "idle",
      focused: false,
      tokens: { am_role: "executor", branch: "main" },
    });
    expect(v.herdr?.tokens).toEqual({ am_role: "executor" });
  });

  it("adopts a role and a parent pane that an agent wrote", () => {
    const reg = new Registry(":memory:");
    const orch = herdrView("w1:p1", "claude", "s1");
    const worker = withTokens(herdrView("w1:p2", "codex", "s2"), { am_role: "executor", am_parent: "w1:p1" });
    const rows = reg.reconcile([orch, worker], T0, true);
    const got = tokenAdoptions([orch, worker], rows, new Map());
    expect(got).toEqual([{ id: rows.get(worker.key)!.id, patch: { role: "executor", parentId: rows.get(orch.key)!.id } }]);
  });

  it("ignores tokens equal to what the manager last wrote", () => {
    const reg = new Registry(":memory:");
    const orch = herdrView("w1:p1", "claude", "s1");
    const worker = withTokens(herdrView("w1:p2", "codex", "s2"), { am_role: "executor", am_parent: "w1:p1" });
    const rows = reg.reconcile([orch, worker], T0, true);
    const written = new Map([["w1:p2", JSON.stringify({ am_id: "x", am_role: "executor", am_parent: "w1:p1" })]]);
    expect(tokenAdoptions([orch, worker], rows, written)).toEqual([]);
  });

  it("skips an unknown role and a parent that names no agent", () => {
    const reg = new Registry(":memory:");
    const worker = withTokens(herdrView("w1:p2", "codex"), { am_role: "boss", am_parent: "w9:p9" });
    const rows = reg.reconcile([worker], T0, true);
    expect(tokenAdoptions([worker], rows, new Map())).toEqual([]);
  });

  it("resolves a parent by manager id, snapshot key or pane id", () => {
    const reg = new Registry(":memory:");
    const app = view({ key: "claude-app:local_abc" });
    const pane = herdrView("w1:p1", "claude");
    const rows = reg.reconcile([app, pane], T0, true);
    const appId = rows.get(app.key)!.id;
    expect(resolveParentToken(appId, [app, pane], rows)).toBe(appId);
    expect(resolveParentToken("claude-app:local_abc", [app, pane], rows)).toBe(appId);
    expect(resolveParentToken("w1:p1", [app, pane], rows)).toBe(rows.get(pane.key)!.id);
    expect(resolveParentToken("nothing", [app, pane], rows)).toBeNull();
  });
});

describe("openTarget", () => {
  const byKey = (list: AgentView[]) => new Map(list.map((a) => [a.key, a]));

  it("uses each app's link, or the app when there is none", () => {
    const claude = view({ key: "claude-app:local_1a", app: { id: "local_1a", model: null } });
    const codex = view({
      key: "codex-app:t",
      source: "codex-app",
      app: { id: "019a0000-0000-7000-8000-000000000000", model: null },
    });
    const agy = view({ key: "agy-app:c", source: "agy-app", app: { id: "c", model: null } });
    const m = byKey([claude, codex, agy]);
    expect(openTarget(claude, m)).toEqual({ kind: "url", url: "claude://code/continue?session=local_1a" });
    expect(openTarget(codex, m)).toEqual({ kind: "url", url: "codex://threads/019a0000-0000-7000-8000-000000000000" });
    expect(openTarget(agy, m)).toEqual({ kind: "app", app: "Antigravity" });
  });

  it("falls back to the app when an id does not match the link format", () => {
    const odd = view({ key: "claude-app:x", app: { id: "x&evil=1", model: null } });
    expect(openTarget(odd, byKey([odd]))).toEqual({ kind: "app", app: "Claude" });
  });

  it("focuses herdr agents and opens a subagent's parent", () => {
    const pane = herdrView("w1:p3", "claude");
    const sub = view({ key: "claude-subagent:x", source: "claude-subagent", parentKey: pane.key });
    const orphan = view({ key: "claude-subagent:y", source: "claude-subagent" });
    const m = byKey([pane, sub, orphan]);
    expect(openTarget(sub, m)).toEqual({ kind: "herdr", paneId: "w1:p3" });
    expect(openTarget(orphan, m)).toBeNull();
  });
});

describe("herdrTerminalApp", () => {
  it("finds the .app bundle above a herdr client, ignoring the server", () => {
    const ps = [
      "  1     0 /sbin/launchd",
      "500     1 /Applications/Ghostty.app/Contents/MacOS/ghostty",
      "501   500 /usr/bin/login -flp me /bin/zsh",
      "502   501 -zsh",
      "503   502 /Users/me/.local/bin/herdr",
      "600     1 /Users/me/.local/bin/herdr server",
    ].join("\n");
    expect(herdrTerminalApp(ps)).toBe("/Applications/Ghostty.app");
  });

  it("returns null when only the server runs", () => {
    expect(herdrTerminalApp("600 1 /Users/me/.local/bin/herdr server")).toBeNull();
  });
});

import { verifyActorWorkstreamMembership, type ExperimentLogRouteContext } from "../server/experimentLogRoutes.ts";

it("rejects retired pane roles and experiment log access even for an old registration",()=>{
  const registry=new Registry(":memory:");
  try {
    const agent=withTokens(herdrView("w1:p2","codex"),{am_role:"coordinator"});
    const rows=registry.reconcile([agent],T0,true);
    expect(tokenAdoptions([agent],rows,new Map())).toEqual([]);
    agent.id=rows.get(agent.key)!.id;
    agent.role="coordinator";
    for(const coordinatorId of [null,agent.id]) {
      const ctx={registry,getActorsContext:()=>({agents:[agent],ideas:[],workstreams:[
        {id:"ws",name:"test",mainId:null,threadIds:[],coordinatorId},
      ]})} as unknown as ExperimentLogRouteContext;
      expect(()=>verifyActorWorkstreamMembership(ctx,agent.key,"ws")).toThrow(/retired|not in any workstream/);
    }
  } finally {registry.close();}
});
