import { afterEach, expect, it, vi } from "vitest";
import { readWireSnapshot } from "../web/src/api.ts";

afterEach(() => vi.unstubAllGlobals());

it("reads historical seat fields without exposing retired mutations", async () => {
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
  }
});
