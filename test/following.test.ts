import { describe, expect, it } from "vitest";
import { Registry, RegistryError } from "../server/registry.ts";
import { filterForest, followedThreads, matchingAncestors, matchesQuery, previewWorkers, suggestions, workerSummary } from "../shared/following.ts";
import { buildForest } from "../shared/tree.ts";
import { herdrView, view } from "./helpers.ts";

const PROJECT = "/Users/me/research";

describe("workerSummary", () => {
  it("counts reliable working, needs input, and desktop activity as last seen (not working)", () => {
    const agents = [
      view({ key: "ui", role: "user-interface" }),
      { ...herdrView("w1:p1", "codex"), parentKey: "ui", status: "working" as const },
      { ...herdrView("w1:p2", "claude"), parentKey: "ui", status: "blocked" as const },
      view({ key: "codex-app:c", source: "codex-app", parentKey: "ui", status: "active" }),
      view({ key: "agy-app:a", source: "agy-app", parentKey: "ui", status: "working" }),
    ];
    const [root] = buildForest(agents);
    expect(workerSummary(root!)).toEqual({ working: 2, needsInput: 1, seenRecently: 1, total: 4 });
  });
});

describe("worker preview", () => {
  it("includes and expands the branch of a blocked worker after twelve working siblings", () => {
    const agents = [
      view({ key: "thread" }),
      ...Array.from({ length: 12 }, (_, i) => view({ key: `working-${i}`, parentKey: "thread", status: "working" })),
      view({ key: "idle-parent", parentKey: "thread", status: "idle" }),
      view({ key: "blocked", parentKey: "idle-parent", status: "blocked" }),
    ];
    const [thread] = buildForest(agents);
    const reveal = matchingAncestors(thread!.children, (agent) => agent.status === "blocked");
    const preview = previewWorkers(thread!.children, reveal, 12);
    expect(workerSummary(thread!).needsInput).toBe(1);
    expect(reveal).toEqual(new Set(["idle-parent"]));
    expect(preview[0]!.agent.key).toBe("idle-parent");
    expect(preview).toHaveLength(12);
  });

  it("keeps every blocked branch when the preview limit is smaller", () => {
    const [thread] = buildForest([
      view({ key: "thread" }),
      view({ key: "blocked-1", parentKey: "thread", status: "blocked" }),
      view({ key: "blocked-2", parentKey: "thread", status: "blocked" }),
      view({ key: "idle", parentKey: "thread", status: "idle" }),
    ]);
    expect(previewWorkers(thread!.children, new Set(), 1).map((node) => node.agent.key)).toEqual(["blocked-1", "blocked-2"]);
  });
});

describe("followedThreads", () => {
  it("keeps two followed threads in one project apart, each with its own workers", () => {
    const agents = [
      view({ key: "claude-app:theory", role: "user-interface", followed: true, projects: [PROJECT], lastActivityAt: 10 }),
      view({ key: "codex-app:applied", source: "codex-app", role: "user-interface", followed: true, projects: [PROJECT], lastActivityAt: 20 }),
      { ...herdrView("w1:p1", "codex"), parentKey: "claude-app:theory", status: "working" as const, projects: [PROJECT] },
      { ...herdrView("w1:p2", "claude"), parentKey: "codex-app:applied", status: "blocked" as const, projects: [PROJECT] },
      view({ key: "claude-app:other", role: "user-interface", projects: [PROJECT] }),
    ];
    const threads = followedThreads(buildForest(agents), agents);
    expect(threads.map((t) => t.agent.key)).toEqual(["codex-app:applied", "claude-app:theory"]);
    expect(threads.map((t) => workerSummary(t))).toEqual([
      { working: 0, needsInput: 1, seenRecently: 0, total: 1 },
      { working: 1, needsInput: 0, seenRecently: 0, total: 1 },
    ]);
    expect(suggestions(agents).map((a) => a.key)).toEqual([]); // "other" has no registry id
  });

  it("finds a followed agent that is not a root", () => {
    const agents = [view({ key: "a" }), view({ key: "b", parentKey: "a", followed: true })];
    expect(followedThreads(buildForest(agents), agents).map((t) => t.agent.key)).toEqual(["b"]);
  });
});

describe("suggestions", () => {
  it("lists unfollowed user-interface agents, newest first", () => {
    const agents = [
      view({ key: "x", id: "1", role: "user-interface", lastActivityAt: 1 }),
      view({ key: "y", id: "2", role: "user-interface", lastActivityAt: 5 }),
      view({ key: "z", id: "3", role: "user-interface", followed: true }),
      view({ key: "w", id: "4", role: "executor" }),
    ];
    expect(suggestions(agents).map((a) => a.key)).toEqual(["y", "x"]);
  });
});

describe("search", () => {
  it("matches every word against title, note, kind and project", () => {
    const a = view({ key: "k", title: "Lineage inference", kind: "codex", projects: [PROJECT], roleNote: "theory" });
    expect(matchesQuery(a, "lineage research")).toBe(true);
    expect(matchesQuery(a, "THEORY codex")).toBe(true);
    expect(matchesQuery(a, "velocity")).toBe(false);
    expect(matchesQuery(a, "  ")).toBe(true);
  });

  it("keeps matching nodes with their children, and the ancestors of matches", () => {
    const agents = [view({ key: "root" }), view({ key: "mid", parentKey: "root" }), view({ key: "hit", parentKey: "mid" }), view({ key: "kid", parentKey: "hit" })];
    const [root] = filterForest(buildForest(agents), (a) => a.key === "hit");
    expect(root!.agent.key).toBe("root");
    expect(root!.children[0]!.children[0]!.agent.key).toBe("hit");
    expect(root!.children[0]!.children[0]!.children.map((c) => c.agent.key)).toEqual(["kid"]);
    expect(matchingAncestors([root!], (a) => a.key === "hit")).toEqual(new Set(["root", "mid"]));
  });
});

describe("Registry follows", () => {
  it("follows and unfollows by agent id, independent of project", () => {
    const reg = new Registry(":memory:");
    const rows = reg.reconcile([view({ key: "claude-app:a", projects: [PROJECT] }), view({ key: "claude-app:b", projects: [PROJECT] })], 1, true);
    const a = rows.get("claude-app:a")!.id;
    const b = rows.get("claude-app:b")!.id;
    reg.update(a, { followed: true }, new Map());
    reg.update(b, { followed: true }, new Map());
    expect(reg.followedIds()).toEqual(new Set([a, b]));
    reg.update(a, { followed: false }, new Map());
    expect(reg.followedIds()).toEqual(new Set([b]));
  });

  it("rejects a non-boolean followed value", () => {
    const reg = new Registry(":memory:");
    const id = reg.reconcile([view({ key: "claude-app:a" })], 1, true).get("claude-app:a")!.id;
    expect(() => reg.update(id, { followed: "yes" as unknown as boolean }, new Map())).toThrow(RegistryError);
  });
});
