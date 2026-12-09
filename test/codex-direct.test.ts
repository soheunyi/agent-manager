import { expect, it, vi } from "vitest";
import { submitLoadedChat } from "../server/codexDirect.ts";

const threadId = "target";
const text = "Message from the coordinator";

function responder(results: Record<string, unknown>) {
  const calls = vi.fn(async (method: string, _params: Record<string, unknown>) => {
    if (!(method in results)) throw new Error("unexpected method " + method);
    return results[method];
  });
  return { calls, rpc: <T>(method: string, params: Record<string, unknown>) => calls(method, params) as Promise<T> };
}
it("starts a turn in the idle destination with the full text", async () => {
  const { rpc, calls } = responder({ "thread/read": { thread: { id: threadId, status: { type: "idle" } } },
    "turn/start": { turn: { id: "new" } } });
  await expect(submitLoadedChat(rpc, threadId, text)).resolves.toBe(true);
  expect(calls).toHaveBeenLastCalledWith("turn/start", {threadId, input: [{type: "text", text}]});
});
it("steers only the observed active turn", async () => {
  const { rpc, calls } = responder({ "thread/read": { thread: { id: threadId, status: { type: "active", activeFlags: [] } } },
    "thread/turns/list": { data: [{ id: "running", status: "inProgress" }] }, "turn/steer": { turnId: "running" } });
  await expect(submitLoadedChat(rpc, threadId, text)).resolves.toBe(true);
  expect(calls).toHaveBeenLastCalledWith("turn/steer", {threadId, expectedTurnId: "running", input: [{type: "text", text}]});
});
it.each([{type: "notLoaded"}, {type: "active", activeFlags: ["waitingOnApproval"]}])(
  "leaves the inbox available for an unavailable chat", async status => {
    const { rpc, calls } = responder({ "thread/read": { thread: { id: threadId, status } } });
    await expect(submitLoadedChat(rpc, threadId, text)).resolves.toBe(false);
    expect(calls).toHaveBeenCalledTimes(1);
  });
