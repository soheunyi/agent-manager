import { describe, expect, it } from "vitest";
import { groupByProject, NO_PROJECT } from "../shared/grouping.ts";
import { collect } from "../server/snapshot.ts";
import { LineSplitter } from "../server/herdr.ts";
import { tokenFromRequest, tokenMatches } from "../server/auth.ts";
import type { AgentView } from "../shared/types.ts";

function agent(partial: Partial<AgentView> & Pick<AgentView, "key">): AgentView {
  return {
    id: "",
    source: "claude-app",
    kind: "claude",
    title: partial.key,
    status: "idle",
    projects: [],
    lastActivityAt: null,
    role: "unassigned",
    roleNote: "",
    parentKey: null,
    parentSource: null,
    ...partial,
  };
}

describe("groupByProject", () => {
  it("puts herdr groups first, then newest activity", () => {
    const groups = groupByProject([
      agent({ key: "a", projects: ["/new"], lastActivityAt: 200 }),
      agent({ key: "b", projects: ["/herdr/"], source: "herdr" }),
      agent({ key: "c", projects: ["/old"], lastActivityAt: 100 }),
    ]);
    expect(groups.map((g) => g.project)).toEqual(["/herdr", "/new", "/old"]);
  });
  it("lists a multi-project agent in each group, and project-less agents in one group", () => {
    const groups = groupByProject([agent({ key: "m", projects: ["/x", "/y"] }), agent({ key: "n" })]);
    expect(groups.map((g) => g.project).sort()).toEqual([NO_PROJECT, "/x", "/y"].sort());
  });
});

describe("collect", () => {
  it("keeps other sources when one fails", async () => {
    const snap = await collect(
      {
        herdr: () => {
          throw new Error("socket down");
        },
        "claude-app": () => [agent({ key: "ok" })],
        "codex-app": () => [],
        "agy-app": async () => [],
      },
      1,
    );
    expect(snap.agents.map((a) => a.key)).toEqual(["ok"]);
    expect(snap.health.find((h) => h.source === "herdr")).toMatchObject({ ok: false, error: "socket down" });
  });
});

describe("LineSplitter", () => {
  it("joins lines split across chunks", () => {
    const s = new LineSplitter();
    expect(s.push('{"a":')).toEqual([]);
    expect(s.push('1}\n{"b":2}\n{"c"')).toEqual(['{"a":1}', '{"b":2}']);
    expect(s.push(":3}\n")).toEqual(['{"c":3}']);
  });
});

describe("auth", () => {
  it("accepts only the exact token", () => {
    expect(tokenMatches("abc", "abc")).toBe(true);
    expect(tokenMatches("abc", "abd")).toBe(false);
    expect(tokenMatches("abc", "ab")).toBe(false);
    expect(tokenMatches("abc", null)).toBe(false);
  });
  it("reads the bearer header before the query", () => {
    const url = new URL("http://h/api?token=q");
    expect(tokenFromRequest("Bearer h", url)).toBe("h");
    expect(tokenFromRequest(undefined, url)).toBe("q");
  });
});
