// codex-thread:<id> refs: Codex agents in herdr cannot trust $HERDR_PANE_ID (shared daemon).

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { codexThreadNames, resolveCodexThread } from "../server/codexThreads.ts";
import { resolveAgentRef, whoAmI, type ActionContext } from "../server/actions.ts";
import { Registry } from "../server/registry.ts";
import type { AgentView } from "../shared/types.ts";
import { herdrView, view } from "./helpers.ts";

const titled = (pane: string, title: string, kind = "codex"): AgentView => ({ ...herdrView(pane, kind), title });

describe("resolveCodexThread", () => {
  const names = new Map([
    ["T1", "Review idea workflow changes"],
    ["T2", "Review M2M architecture biases"],
    ["T3", "Twin"],
  ]);
  const agents = [
    titled("w8:p1", "Review idea workflow changes | agent_manager"),
    titled("w6:p2", "Review M2M architecture biases | single_cell_readings"),
    titled("w6:p3", "Review M2M architecture biases | single_cell_readings", "claude"),
    titled("w1:p1", "Twin | a"),
    titled("w1:p2", "Twin | b"),
    view({ key: "codex-app:D1", source: "codex-app", app: { id: "D1", model: null } }),
  ];

  it("finds the pane by the thread's name, not by any pane ID", () => {
    expect(resolveCodexThread("T1", agents, names)).toMatchObject({ agent: { key: "herdr:w8:p1" } });
    expect(resolveCodexThread("T2", agents, names)).toMatchObject({ agent: { key: "herdr:w6:p2" } });
  });

  it("finds a Codex desktop thread by its ID", () => {
    expect(resolveCodexThread("D1", agents, names)).toMatchObject({ agent: { key: "codex-app:D1" } });
  });

  it("refuses to guess between two panes, or without a name", () => {
    expect(resolveCodexThread("T3", agents, names)).toMatchObject({ error: expect.stringMatching(/2 herdr Codex panes.*w1:p1, w1:p2/) });
    expect(resolveCodexThread("T9", agents, names)).toMatchObject({ error: expect.stringMatching(/no name/) });
  });
});

describe("codexThreadNames", () => {
  it("keeps the latest name of each thread and skips broken lines", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-codex-"));
    const file = path.join(dir, "session_index.jsonl");
    fs.writeFileSync(file, ['{"id":"A","thread_name":"old"}', "{broken", '{"id":"A","thread_name":"new"}', '{"id":"B","thread_name":"b"}'].join("\n"));
    expect([...codexThreadNames(file)]).toEqual([["A", "new"], ["B", "b"]]);
    fs.rmSync(dir, { recursive: true });
  });
});

describe("codex-thread refs in actions", () => {
  it("resolves through resolveAgentRef and names the fix in the error", () => {
    const desk = view({ key: "codex-app:D1", source: "codex-app", app: { id: "D1", model: null } });
    expect(resolveAgentRef("codex-thread:D1", [desk])).toBe(desk);
    const reg = new Registry(":memory:");
    const ctx: ActionContext = { registry: reg, agents: [], parentOf: new Map(), prompt: async () => undefined, now: () => 0 };
    expect(() => whoAmI(ctx, "codex-thread:nope")).toThrow(/use your herdr pane ID/);
  });
});
