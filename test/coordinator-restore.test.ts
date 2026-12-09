// Issue #77: an automatic rotation reset the live codex coordinator to a shell, then failed to start
// the fresh session, and nothing restarted it. The server's revive refused the codex session because a
// stopped coordinator keeps only its herdr launch name as title, which never matches the codex thread
// name. Rotation now verifies the session while the coordinator still runs and resumes it in place
// (same kind, same pane) when the fresh start fails.

import { describe, expect, it } from "vitest";
import { restorableSession, restorePreviousCoordinator, type RestoreOps } from "../server/coordinatorRestore.ts";
import { HerdrError } from "../server/herdr.ts";
import { retryWorkerName } from "../server/dispatch.ts";

const SID = "01a24e50-82f1-7723-96f4-f0f8cb734a23";
const NAMES = new Map([[SID, "Coordinate lineage transport"]]);

describe("restorableSession", () => {
  it("accepts a codex session whose thread name matches the live pane title", () => {
    const live = { kind: "codex", herdr: { agentSession: SID, terminalTitle: "Coordinate lineage transport | single_cell_readings" } };
    expect(restorableSession(live, NAMES)).toBe(SID);
  });

  it("rejects a codex session when the title is the herdr launch name (what a stopped record keeps)", () => {
    const stopped = { kind: "codex", herdr: { agentSession: SID, terminalTitle: "coord-transport-with-lineage-t" } };
    expect(restorableSession(stopped, NAMES)).toBeNull();
  });

  it("rejects a codex session whose thread is unknown", () => {
    const live = { kind: "codex", herdr: { agentSession: SID, terminalTitle: "Coordinate lineage transport | x" } };
    expect(restorableSession(live, new Map())).toBeNull();
  });

  it("returns the session for claude and agy, and null without a session", () => {
    expect(restorableSession({ kind: "claude", herdr: { agentSession: SID } }, NAMES)).toBe(SID);
    expect(restorableSession({ kind: "agy", herdr: { agentSession: SID } }, NAMES)).toBe(SID);
    expect(restorableSession({ kind: "claude", herdr: { agentSession: null } }, NAMES)).toBeNull();
    expect(restorableSession({ kind: "claude", herdr: null }, NAMES)).toBeNull();
  });
});

function ops(over: Partial<RestoreOps> & { starts?: { name: string; kind: string; args: string[] }[]; ready?: string[] } = {}): RestoreOps {
  const starts = over.starts ?? [];
  const ready = over.ready ?? [];
  return {
    getAgent: async () => null,
    foregroundPrograms: async () => ["-zsh"],
    startAgent: async (_pane, name, kind, args) => {
      starts.push({ name, kind, args });
    },
    waitReady: async (_pane, _kind, name) => {
      ready.push(name);
    },
    waitForShell: (launch) => launch(),
    ...over,
  };
}

const INPUT = { pane: "w6:pE", kind: "codex", baseName: "coord-transport-with-lineage-t", args: ["resume", SID] };

describe("restorePreviousCoordinator", () => {
  it("resumes the previous session in its own pane with the same kind", async () => {
    const starts: { name: string; kind: string; args: string[] }[] = [];
    const ready: string[] = [];
    const r = await restorePreviousCoordinator(ops({ starts, ready }), INPUT);
    expect(r).toEqual({ restored: true, name: INPUT.baseName });
    expect(starts).toEqual([{ name: INPUT.baseName, kind: "codex", args: ["resume", SID] }]);
    expect(ready).toEqual([INPUT.baseName]);
  });

  it("retries with a suffixed name when herdr still holds the old name on this same pane", async () => {
    const tried: string[] = [];
    const ready: string[] = [];
    const r = await restorePreviousCoordinator(
      ops({
        ready,
        startAgent: async (_pane, name) => {
          tried.push(name);
          if (tried.length === 1) {
            throw new HerdrError("agent_name_taken", `agent name ${name} is already used; candidates: terminal_id=t pane_id=w6:pE workspace_id=w6 tab_id=w6:t1`);
          }
        },
      }),
      INPUT,
    );
    const retried = retryWorkerName(INPUT.baseName, 1);
    expect(tried).toEqual([INPUT.baseName, retried]);
    expect(r).toEqual({ restored: true, name: retried });
    expect(ready).toEqual([retried]);
  });

  it("starts nothing when the pane already runs an agent (the fresh session did launch)", async () => {
    const starts: { name: string; kind: string; args: string[] }[] = [];
    const r = await restorePreviousCoordinator(ops({ starts, getAgent: async () => ({ agent: "codex" }) }), INPUT);
    expect(r.restored).toBe(false);
    expect(starts).toEqual([]);
  });

  it("starts nothing when an agent process is still in the foreground", async () => {
    const starts: { name: string; kind: string; args: string[] }[] = [];
    const r = await restorePreviousCoordinator(ops({ starts, foregroundPrograms: async () => ["/opt/bin/codex"] }), INPUT);
    expect(r.restored).toBe(false);
    expect(starts).toEqual([]);
  });

  it("starts nothing when the pane's processes cannot be read", async () => {
    const starts: { name: string; kind: string; args: string[] }[] = [];
    const r = await restorePreviousCoordinator(ops({ starts, foregroundPrograms: async () => null }), INPUT);
    expect(r.restored).toBe(false);
    expect(starts).toEqual([]);
  });
});
