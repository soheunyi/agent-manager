import { describe, expect, it } from "vitest";
import { codexChildToView, codexNativeRole } from "../server/sources/codexApp.ts";
import { agyRowToView } from "../server/sources/agyApp.ts";
import { claudeSessionOf, projectSlug, subagentToView } from "../server/sources/claudeSubagents.ts";
import { herdrView, view } from "./helpers.ts";

const NOW = 1_800_000_000_000;

describe("Codex spawn edges", () => {
  const row = {
    id: "child",
    cwd: "/p",
    title: "do the thing",
    name: null,
    model: null,
    updated_at_ms: NOW - 1000,
    updated_at: 0,
    agent_nickname: "Kepler",
    source: '{"subagent":{"thread_spawn":{"parent_thread_id":"par","agent_role":"architect"}}}',
    parent_thread_id: "par",
  };
  it("links a child thread to its parent with its native role", () => {
    const v = codexChildToView({ ...row, edge_status: "open" }, NOW);
    expect(v).toMatchObject({
      key: "codex-app:child",
      parentKey: "codex-app:par",
      parentSource: "codex-spawn",
      nativeRole: "architect",
      title: "Kepler · do the thing",
      status: "active",
    });
  });
  it("marks a closed edge as done", () => {
    expect(codexChildToView({ ...row, edge_status: "closed" }, NOW).status).toBe("done");
  });
  it("tolerates bad source JSON", () => {
    expect(codexNativeRole("{")).toBeNull();
    expect(codexNativeRole(null)).toBeNull();
  });
});

describe("Antigravity parents", () => {
  it("links a child conversation", () => {
    const v = agyRowToView(
      {
        conversation_id: "c",
        title: "",
        agent_name: "helper",
        status: "CASCADE_RUN_STATUS_RUNNING",
        source: "",
        workspace_uris: "[]",
        last_modified_time: new Date(NOW).toISOString(),
        killed: 0,
        parent_conversation_id: "p",
      },
      NOW,
    );
    expect(v).toMatchObject({ parentKey: "agy-app:p", parentSource: "agy-parent", title: "helper", status: "working" });
  });
});

describe("Claude subagents", () => {
  it("builds the project slug the way Claude Code names folders", () => {
    expect(projectSlug("/Users/me/agent_manager")).toBe("-Users-me-agent-manager");
  });
  it("finds the session id for app sessions and herdr Claude agents only", () => {
    expect(claudeSessionOf(view({ key: "claude-app:x", app: { id: "x", model: null, cliSessionId: "s1" } }))).toBe("s1");
    expect(claudeSessionOf(herdrView("w1:p1", "claude", "s2"))).toBe("s2");
    expect(claudeSessionOf(herdrView("w1:p2", "codex", "s3"))).toBeNull();
  });
  it("maps a subagent under its parent", () => {
    const parent = view({ key: "claude-app:x", projects: ["/p"] });
    const v = subagentToView(parent, "s1", "a1", { description: "research", agentType: "Explore", finished: true }, NOW, NOW);
    expect(v).toMatchObject({
      key: "claude-subagent:s1:a1",
      parentKey: "claude-app:x",
      parentSource: "claude-subagent",
      projects: ["/p"],
      status: "done",
      nativeRole: "Explore",
    });
  });
});
