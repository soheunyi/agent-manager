import { afterEach, expect, it, vi } from "vitest";
import { patchWorkstream, readWireSnapshot, startCoordinator } from "../web/src/api.ts";

afterEach(() => vi.unstubAllGlobals());

it("uses the running server's role field and start route across a server upgrade", async () => {
  const send = vi.fn(async (_url: string, _init: RequestInit) => Response.json({}));
  vi.stubGlobal("fetch", send);
  for (const name of ["orchestrator", "coordinator"]) {
    const idField = name + "Id";
    const next = readWireSnapshot(JSON.stringify({
      agents: [{ id: "owner", role: name }],
      workstreams: [{ id: "ws", [idField]: "owner" }],
    }));
    expect(next.workstreams?.[0]?.coordinatorId).toBe("owner");
    expect(next.agents[0]?.role).toBe("coordinator");
    await patchWorkstream("ws", { coordinatorId: null });
    expect(JSON.parse(String(send.mock.lastCall?.[1].body))).toEqual({ [idField]: null });
    await startCoordinator("ws", "codex");
    expect(send.mock.lastCall?.[0]).toBe("/api/workstreams/ws/" + name);
  }
});
