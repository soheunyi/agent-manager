import { describe, expect, it } from "vitest";
import { Registry, RegistryError, applyRegistry } from "../server/registry.ts";
import { herdrView, view } from "./helpers.ts";

const T0 = 1_800_000_000_000;

describe("Registry.reconcile", () => {
  it("keeps the same id for an app session across scans", () => {
    const reg = new Registry(":memory:");
    const v = view({ key: "claude-app:local_1" });
    const a = reg.reconcile([v], T0, true).get(v.key)!;
    const b = reg.reconcile([v], T0 + 1, true).get(v.key)!;
    expect(b.id).toBe(a.id);
  });

  it("follows a herdr agent to a new pane by session id", () => {
    const reg = new Registry(":memory:");
    const a = reg.reconcile([herdrView("w1:p1", "claude", "s1")], T0, true).get("herdr:w1:p1")!;
    const b = reg.reconcile([herdrView("w2:p9", "claude", "s1")], T0 + 1, true).get("herdr:w2:p9")!;
    expect(b.id).toBe(a.id);
    expect(b.pane_id).toBe("w2:p9");
  });

  it("matches a session-less herdr agent by pane, but not when the kind changed", () => {
    const reg = new Registry(":memory:");
    const a = reg.reconcile([herdrView("w1:p1", "codex")], T0, true).get("herdr:w1:p1")!;
    const same = reg.reconcile([herdrView("w1:p1", "codex")], T0 + 1, true).get("herdr:w1:p1")!;
    const other = reg.reconcile([herdrView("w1:p1", "claude")], T0 + 2, true).get("herdr:w1:p1")!;
    expect(same.id).toBe(a.id);
    expect(other.id).not.toBe(a.id);
  });

  it("ends unseen herdr rows only when herdr was read successfully", () => {
    const reg = new Registry(":memory:");
    const a = reg.reconcile([herdrView("w1:p1", "codex")], T0, true).get("herdr:w1:p1")!;
    reg.reconcile([], T0 + 1, false);
    expect(reg.get(a.id)!.ended_at).toBeNull();
    reg.reconcile([], T0 + 2, true);
    expect(reg.get(a.id)!.ended_at).toBe(T0 + 2);
  });

  it("gives native children the executor role", () => {
    const reg = new Registry(":memory:");
    const child = view({ key: "codex-app:c1", source: "codex-app", parentKey: "codex-app:p", parentSource: "codex-spawn" });
    expect(reg.reconcile([child], T0, true).get(child.key)!.role).toBe("executor");
  });
});

describe("Registry.update", () => {
  function setup() {
    const reg = new Registry(":memory:");
    const views = [view({ key: "claude-app:a" }), herdrView("w1:p1", "codex"), herdrView("w1:p2", "codex")];
    const rows = reg.reconcile(views, T0, true);
    const id = (k: string) => rows.get(k)!.id;
    return { reg, a: id("claude-app:a"), p1: id("herdr:w1:p1"), p2: id("herdr:w1:p2") };
  }

  it("sets role, note and parent", () => {
    const { reg, a, p1 } = setup();
    const row = reg.update(p1, { role: "orchestrator", roleNote: "main", parentId: a }, new Map());
    expect(row).toMatchObject({ role: "orchestrator", role_note: "main", parent_id: a });
  });

  it("rejects self-parent, unknown parent, bad role and cycles", () => {
    const { reg, a, p1, p2 } = setup();
    expect(() => reg.update(p1, { parentId: p1 }, new Map())).toThrow(RegistryError);
    expect(() => reg.update(p1, { parentId: "00000000-0000-0000-0000-000000000000" }, new Map())).toThrow(/unknown parent/);
    expect(() => reg.update(p1, { role: "boss" as never }, new Map())).toThrow(/role must be/);
    // p2 -> p1 already (effective); p1 -> p2 would loop.
    expect(() => reg.update(p1, { parentId: p2 }, new Map([[p2, p1], [p1, a]]))).toThrow(/cycle/);
  });

  it("clears a declared parent with null", () => {
    const { reg, a, p1 } = setup();
    reg.update(p1, { parentId: a }, new Map());
    expect(reg.update(p1, { parentId: null }, new Map()).parent_id).toBeNull();
  });
});

describe("applyRegistry", () => {
  it("lets a declared parent win and drops parents missing from the snapshot", () => {
    const reg = new Registry(":memory:");
    const ui = view({ key: "claude-app:ui" });
    const orch = herdrView("w1:p1", "claude");
    const orphan = view({ key: "codex-app:c", source: "codex-app", parentKey: "codex-app:gone", parentSource: "codex-spawn" });
    let rows = reg.reconcile([ui, orch, orphan], T0, true);
    reg.update(rows.get(orch.key)!.id, { parentId: rows.get(ui.key)!.id }, new Map());
    rows = reg.reconcile([ui, orch, orphan], T0 + 1, true);
    const out = new Map(applyRegistry([ui, orch, orphan], rows).map((v) => [v.key, v]));
    expect(out.get(orch.key)).toMatchObject({ parentKey: ui.key, parentSource: "declared" });
    expect(out.get(orphan.key)).toMatchObject({ parentKey: null, parentSource: null });
    expect(out.get(ui.key)!.id).toBe(rows.get(ui.key)!.id);
  });
});
