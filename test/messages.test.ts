import { describe, expect, it } from "vitest";
import { Registry } from "../server/registry.ts";

describe("message log", () => {
  it("returns messages to one agent, newest first", () => {
    const reg = new Registry(":memory:");
    const base = { from_agent_id: null, via: "web" as const, error: null };
    reg.logMessage({ ...base, to_agent_id: "a", text: "first", sent_at: 1, outcome: "submitted" });
    reg.logMessage({ ...base, to_agent_id: "b", text: "other", sent_at: 2, outcome: "submitted" });
    const failed = reg.logMessage({ ...base, to_agent_id: "a", text: "second", sent_at: 3, outcome: "error", error: "agent_blocked" });
    const rows = reg.messagesTo("a");
    expect(rows.map((r) => r.text)).toEqual(["second", "first"]);
    expect(rows[0]).toMatchObject({ id: failed.id, outcome: "error", error: "agent_blocked" });
  });

  it("limits the number of rows", () => {
    const reg = new Registry(":memory:");
    for (let i = 0; i < 5; i++) {
      reg.logMessage({ from_agent_id: null, to_agent_id: "a", text: `m${i}`, sent_at: i, via: "web", outcome: "submitted", error: null });
    }
    expect(reg.messagesTo("a", 2).map((r) => r.text)).toEqual(["m4", "m3"]);
  });
});
