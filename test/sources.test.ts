import { describe, expect, it } from "vitest";
import { claudeRecordToView } from "../server/sources/claudeApp.ts";
import { codexRowToView } from "../server/sources/codexApp.ts";
import { agyRowToView, agyStatus, parseWorkspaceUris } from "../server/sources/agyApp.ts";
import { ACTIVE_WINDOW_MS, appStatus } from "../server/sources/status.ts";
import { herdrAgentToView } from "../server/snapshot.ts";

const NOW = 1_800_000_000_000;

describe("appStatus", () => {
  it("is active inside the window and recent outside it", () => {
    expect(appStatus(NOW - 1000, NOW)).toBe("active");
    expect(appStatus(NOW - ACTIVE_WINDOW_MS - 1, NOW)).toBe("recent");
    expect(appStatus(null, NOW)).toBe("unknown");
  });
});

describe("claudeRecordToView", () => {
  it("maps a session record", () => {
    const v = claudeRecordToView(
      { sessionId: "local_1", cwd: "/p", title: "T", model: "m", lastActivityAt: NOW - 1000 },
      NOW,
    );
    expect(v).toMatchObject({ key: "claude-app:local_1", status: "active", projects: ["/p"], title: "T" });
  });
  it("drops archived and id-less records", () => {
    expect(claudeRecordToView({ sessionId: "x", isArchived: true }, NOW)).toBeNull();
    expect(claudeRecordToView({ title: "no id" }, NOW)).toBeNull();
  });
});

describe("codexRowToView", () => {
  it("prefers name, then title, and falls back to seconds when ms is null", () => {
    const v = codexRowToView(
      { id: "t1", cwd: "/p", title: "first prompt", name: null, model: null, updated_at_ms: null, updated_at: 100 },
      NOW,
    );
    expect(v.title).toBe("first prompt");
    expect(v.lastActivityAt).toBe(100_000);
    expect(v.status).toBe("recent");
  });
});

describe("Antigravity", () => {
  it("maps run states", () => {
    expect(agyStatus("CASCADE_RUN_STATUS_IDLE")).toBe("idle");
    expect(agyStatus("CASCADE_RUN_STATUS_RUNNING")).toBe("working");
    expect(agyStatus("SOMETHING_NEW")).toBe("unknown");
  });
  it("parses file URIs and ignores bad input", () => {
    expect(parseWorkspaceUris('["file:///Users/a/b%20c","https://x"]')).toEqual(["/Users/a/b c"]);
    expect(parseWorkspaceUris("not json")).toEqual([]);
  });
  it("turns old idle conversations into recent", () => {
    const row = {
      conversation_id: "c1",
      title: "",
      status: "CASCADE_RUN_STATUS_IDLE",
      source: "",
      workspace_uris: '["file:///p"]',
      killed: 0,
    };
    const old = agyRowToView({ ...row, last_modified_time: new Date(NOW - ACTIVE_WINDOW_MS - 1).toISOString() }, NOW);
    const fresh = agyRowToView({ ...row, last_modified_time: new Date(NOW - 1000).toISOString() }, NOW);
    expect(old.status).toBe("recent");
    expect(fresh.status).toBe("idle");
    expect(fresh.title).toBe("(untitled)");
  });
});

describe("herdrAgentToView", () => {
  it("uses foreground cwd and the name before the terminal title", () => {
    const v = herdrAgentToView({
      pane_id: "w1:p1",
      workspace_id: "w1",
      tab_id: "w1:t1",
      agent: "codex",
      agent_status: "working",
      cwd: "/shell",
      foreground_cwd: "/fg",
      focused: false,
      name: "reviewer",
      terminal_title_stripped: "title",
    });
    expect(v).toMatchObject({ key: "herdr:w1:p1", title: "reviewer", projects: ["/fg"], status: "working" });
  });
});
