import { expect, it, vi } from "vitest";
import type { AgentView } from "../shared/types.ts";
import type { HerdrAgent } from "../server/herdr.ts";
import { assertSeatEditable, startBoundCoordinator } from "../server/localCoordinator.ts";
import { herdrView } from "./helpers.ts";

function boot(kind = "codex") {
  const pane = "w1:p1", name = "coord-test";
  const view = herdrView(pane, kind, "other-pane");
  const candidate = { ...view, id: "active", session: null, herdr: { ...view.herdr!, name } };
  const ready: HerdrAgent = {
    pane_id: pane, workspace_id: "w1", tab_id: "w1:t1", name, agent: kind, agent_status: "idle",
    interactive_ready: true, focused: false, agent_session: { value: "new" },
  };
  const state: { seat: string | null; views: AgentView[]; first: AgentView[]; final: AgentView[] } =
    { seat: null, views: [], first: [candidate], final: [candidate] };
  const start = vi.fn(), prompt = vi.fn(async (_pane: string) => {});
  const bind = vi.fn((id: string) => { state.seat = id; });
  const refresh = vi.fn(async () => { state.views = state.seat === candidate.id ? state.final : state.first; });
  const ops = {
    agents: () => state.views, binding: () => state.seat, bind, refresh,
    launch: async (_current: AgentView | undefined, check: () => void) => {
      await Promise.resolve();
      check();
      start();
      return { pane, name, where: "work" };
    },
    pause: async () => {},
    ready: vi.fn(async () => ready), prompt,
  };
  return { run: () => startBoundCoordinator(state.seat, kind, ops), ops, state, candidate, start };
}

it("prompts a verified Codex launch despite unrelated shared-daemon raw session drift", async () => {
  const { run, ops, state, candidate } = boot();
  state.final = [{ ...candidate, session: { product: "codex", id: "confirmed" } }];
  await run();
  expect(ops.refresh).toHaveBeenCalledTimes(2);
  expect(ops.bind).toHaveBeenCalledExactlyOnceWith("active");
  expect(ops.prompt).toHaveBeenCalledExactlyOnceWith("w1:p1");
});

it("checks the refreshed occupant, binding and resolved session after readiness", async () => {
  for (const cause of ["pane", "binding", "session", "missing", "remote", "duplicate"]) {
    const { run, ops, state, candidate } = boot();
    if (cause === "pane") state.final = [{ ...candidate, id: "other" }];
    if (cause === "missing") state.final = [];
    if (cause === "remote") state.final = [{ ...candidate, key: "machine:hub:codex:other" }];
    if (cause === "duplicate") state.final = [candidate, candidate];
    if (cause === "binding") {
      const ready = ops.ready.getMockImplementation()!;
      ops.ready.mockImplementation(async () => { state.seat = "other"; return ready(); });
    }
    if (cause === "session") {
      state.first = [{ ...candidate, session: { product: "codex", id: "one" } }];
      state.final = [{ ...candidate, session: { product: "codex", id: "two" } }];
    }
    await expect(run(), cause).rejects.toMatchObject({ status: 409 });
    expect(ops.prompt).not.toHaveBeenCalled();
  }
});

it("does not apply the shared-daemon exception to a conflicting Claude session", async () => {
  const { run, ops, state, candidate } = boot("claude");
  state.final = [{ ...candidate, session: { product: "claude", id: "different" } }];
  await expect(run()).rejects.toMatchObject({ status: 409 });
  expect(ops.prompt).not.toHaveBeenCalled();
});

it("can bind an actual stopped local seat rediscovered under its original manager ID", async () => {
  const { run, state, candidate, ops } = boot();
  state.seat = candidate.id;
  state.views = [{ ...candidate, status: "stopped", herdr: undefined,
    stopped: { paneId: "w1:p1", agentSession: null, stoppedAt: 1 } }];
  await run();
  expect(ops.prompt).toHaveBeenCalledOnce();
});

it("blocks a concurrent seat edit and rechecks ownership before launch", async () => {
  const { run, state, start } = boot();
  const seats = new Set(["work"]);
  expect(() => assertSeatEditable(seats, "work", false)).toThrow(/handoff/);
  expect(() => assertSeatEditable(seats, "other", true)).toThrow(/handoff/);
  assertSeatEditable(seats, "other", false);
  const pending = run();
  state.seat = "other";
  await expect(pending).rejects.toMatchObject({ status: 409 });
  expect(start).not.toHaveBeenCalled();
});

it("withholds prompt and binding when no unique eligible launch appears", async () => {
  const { run, state, ops } = boot();
  state.first = [];
  await expect(run()).rejects.toMatchObject({ status: 409 });
  expect(ops.bind).not.toHaveBeenCalled();
  expect(ops.ready).not.toHaveBeenCalled();
  expect(ops.prompt).not.toHaveBeenCalled();
});
