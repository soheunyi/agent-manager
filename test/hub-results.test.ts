import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { includeResults, publishResult } from "../server/hubResults.ts";
import { parseAgent, type HubAgent } from "../shared/hubProtocol.ts";

it("shares an explicit result only for a unique matching provider and session until cleared or expired", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "am-result-"));
  const file = path.join(root, "results.db");
  const agent: HubAgent = { provider: "codex", session: "one", pane: "w1:p1", status: "done", revision: "123" };
  try {
    expect(includeResults([agent], file)).toEqual([agent]);
    publishResult("codex", "one", "3 jobs completed", file, 100);
    const rows = includeResults([agent, { ...agent, session: "two" }, { ...agent, provider: "claude" }], file, 120);
    expect(rows.map(a => parseAgent(a).summary)).toEqual(["3 jobs completed", undefined, undefined]);
    expect(agent.summary).toBeUndefined();
    expect(includeResults([agent, agent], file, 150)[0]?.summary).toBeUndefined();
    publishResult("codex", "one", null, file, 160);
    expect(includeResults([agent], file, 161)[0]?.summary).toBeUndefined();
    publishResult("codex", "one", "later", file, 200);
    expect(includeResults([agent], file, 86400200)[0]?.summary).toBeUndefined();
    for (const text of ["Bearer example", "amp_" + "a".repeat(64), "secret=example", "x".repeat(2001)]) {
      expect(() => publishResult("codex", "one", text, file)).toThrow();
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
