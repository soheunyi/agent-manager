import { expect, it, vi } from "vitest";
import { decideDispatch, DispatchCoordinator, stoppedRestoreTarget, type DispatchRequest } from "../server/dispatch.ts";
import { stoppedHerdrView } from "../server/snapshot.ts";
import type { RegistryRow } from "../server/registry.ts";

const stopped = { ...stoppedHerdrView({ id: "cospar", pane_id: "w6:pS", agent_session: "prior-session",
  kind: "claude" } as RegistryRow), id: "cospar", key: "claude:prior-session" };
const deep = { pane: "w6:pT", state: "idle", idleSince: 1, kind: "claude", sessionId: "deep-session" };
const history = [{ agent_id: stopped.id, workstream_id: "ws", closed_at: 2, label: "CoSpar", started_at: 1, last_task_at: 1, task: null }];
const request: DispatchRequest = { brief: "Check existing results", idea: "idea", label: "CoSpar", followUp: stopped.key };
const restore = stoppedRestoreTarget(request, [stopped], history, [deep], "ws");
const input = { slots: [deep], request: { ...request, restore }, now: 3, usage: [], workstreamId: "ws" };

it("resumes a closed dispatch record in a free pane and preserves the other idle worker", async () => {
  expect(restore).toEqual({ agentId: stopped.id, kind: "claude", sessionId: "prior-session" });
  const startInPane = vi.fn(async () => ({ paneId: "free", sessionId: "prior-session" }));
  const executor = { splitWorkerPane: vi.fn(async () => "free"), startInPane, assign: vi.fn(), prompt: vi.fn() };
  const result = await new DispatchCoordinator(executor).dispatch(input);
  expect(result.decision.action).toBe("new-slot");
  expect(startInPane).toHaveBeenCalledWith(expect.objectContaining({ paneId: "free", args: ["--resume", "prior-session"], replaceExisting: false }));
  expect(executor.prompt).toHaveBeenCalledWith("free", request.brief);
});
it("queues at capacity and rejects an unknown recovery reference", () => {
  expect(decideDispatch({ ...input, cap: 1 }).action).toBe("queue");
  expect(() => decideDispatch({ ...input, request })).toThrow(/verified session/);
  expect(stoppedRestoreTarget(request, [stopped], history, [deep], "other-workstream")).toBeUndefined();
});
