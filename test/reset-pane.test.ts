// resetPaneToShell: after /exit, agy quits to the shell while herdr can still report "agy" for a moment.
// The first live reuse of a dispatch slot failed with "foreground process changed during reset" in that window.

import { describe, expect, it } from "vitest";
import { HerdrError, resetPaneToShell, type HerdrAgent, type HerdrPane, type HerdrProcessInfo } from "../server/herdr.ts";

type Proc = { pid: number; name: string; argv: string[] };

function fakes(afterExit: Proc[]) {
  let exited = false;
  const pane = { pane_id: "w8:pk", agent: "agy", agent_status: "idle" } as unknown as HerdrPane;
  const agent = { agent: "agy", agent_status: "idle", pane_id: "w8:pk" } as unknown as HerdrAgent;
  return {
    socketPath: "/dev/null",
    timeoutMs: 2000,
    pollMs: 1,
    sleep: async () => undefined,
    // herdr keeps reporting agy even after the process exits.
    getPane: async () => pane,
    getAgent: async () => agent,
    getPaneProcessInfo: async (): Promise<HerdrProcessInfo> => ({
      pane_id: "w8:pk",
      foreground_processes: exited ? afterExit : [{ pid: 100, name: "agy", argv: ["agy", "--model", "m"] }],
    }),
    sendPaneText: async () => {
      exited = true;
    },
    sendPaneKeys: async () => undefined,
  };
}

describe("resetPaneToShell", () => {
  it("finishes when only the shell is left in the foreground, even if herdr still names the agent", async () => {
    await expect(resetPaneToShell("w8:pk", fakes([{ pid: 200, name: "zsh", argv: ["-zsh"] }]))).resolves.toBeUndefined();
  });

  it("still refuses when a different agent process took the pane", async () => {
    const err = await resetPaneToShell("w8:pk", fakes([{ pid: 300, name: "agy", argv: ["agy"] }])).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HerdrError);
    expect((err as HerdrError).code).toBe("occupant_changed");
  });
});
