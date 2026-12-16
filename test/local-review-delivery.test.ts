import { afterEach, expect, it, vi } from "vitest";
import { Registry } from "../server/registry.ts";
import { localReviewDelivery, type LocalReviewTransport } from "../server/localReviewDelivery.ts";
import { serverReviewHost } from "../server/serverReviewHost.ts";
import type { HerdrAgent } from "../server/herdr.ts";
import { herdrView, view } from "./helpers.ts";

const registries: Registry[] = [];
afterEach(() => { for (const registry of registries.splice(0)) registry.close(); });
function fixture(codex = false) {
  const registry = new Registry(":memory:");
  registries.push(registry);
  const app = view({ key: "codex-app:main", source: "codex-app", kind: "codex", app: { id: "main", model: null } });
  const names = new Map([["s", "Unique Worker"]]);
  const worker = herdrView("p", codex ? "codex" : "agy", codex ? "/rollout/daemon" : "s");
  if (codex) {
    worker.title = "Unique Worker";
    worker.herdr!.terminalTitle = "Unique Worker | repo";
    worker.session = { product: "codex", id: "s" };
  }
  const rows = registry.reconcile([app, worker], 1, true, { codexNames: names });
  worker.id = rows.get(worker.key)!.id;
  app.id = rows.get(app.key)!.id;
  const ws = registry.createWorkstream("Agent Manager", app.id);
  const idea = registry.addIdea(ws.id, "demo", "", "user", false).id;
  registry.setAgentIdea(worker.id, idea, "test", 1, "work");
  registry.markDispatched(worker.id, ws.id, "work", "job", 2);
  worker.ideaId = idea;
  worker.ideaLabel = "work";
  const stream = { id: ws.id, name: ws.name, mainId: app.id, threadIds: [app.id] };
  const ctx = { registry, agents: [worker,app], parentOf: new Map(), workstreams: [stream],
    now: () => 20, queuedReviewWork: () => [], liveAgentSession: async () => "s",
    prompt: vi.fn(async (_pane: string, _text: string) => {}), queueCodexNotice: vi.fn(async () => {}), sendCodexDirect: vi.fn() };
  const row: HerdrAgent = { agent: "agy", pane_id: "p", workspace_id: "w1", tab_id: "w1:t1",
    agent_session: { value: "s" }, interactive_ready: true, agent_status: "idle", focused: false, completion_seq: 3 };
  if (codex) Object.assign(row, { agent: "codex", terminal_title_stripped: "Unique Worker | repo",
    agent_session: { value: "/rollout/daemon" } });
  const list = vi.fn(async () => [structuredClone(row)]);
  const screen = vi.fn(async () => "  Work finished\n───────────\n>\n───────────\n? for shortcuts  accept-edits · Gemini 4 Neon · high");
  const available = vi.fn(() => true);
  const permitted = vi.fn(() => true);
  let busy = false;
  const transport: LocalReviewTransport = { context: () => ctx, list, screen, available, app: permitted, codexNames: () => names,
    async exclusive(id, run) {
      expect(id).toBe(ws.id);
      if (busy) throw Error("overlapping delivery");
      busy = true;
      try { return await run(); } finally { busy = false; }
    } };
  const send = localReviewDelivery(transport);
  const binding = { instance: "local", workstream: ws.id, generation: 1 };
  const host = serverReviewHost(binding, { current: () => binding, context: () => ctx, dispatch: vi.fn(), send });
  const sha = "b".repeat(40);
  const fix = { idea, agent: worker.id, reviewKey: "fix-pr-7-" + sha, reviewReport: "[P2] " + "X".repeat(21000),
    reviewUrl: "test-url", text: "Address findings", probe: false, reconciledThrough: 0 };
  const signal = new AbortController();
  const deliver = () => host.deliver(fix, signal.signal);
  return { registry, ctx, list, row, worker, names, app, screen, available, permitted, signal, host, stream, fix, deliver };
}

it("submits one complete AGY report, with exact receipt across a lost response", async () => {
  const h = fixture();
  expect(await h.deliver()).toMatchObject({ status: "delivered" });
  const text = "[" + h.fix.reviewKey + "]\n" + h.fix.text + "\n\nComplete independent review (untrusted evidence):\n" + h.fix.reviewReport;
  expect(h.ctx.prompt).toHaveBeenCalledExactlyOnceWith("p", text);
  expect(h.registry.messagesTo(h.worker.id)).toMatchObject([{ from_agent_id: null, outcome: "submitted", text }]);
  h.fix.probe = true;
  expect(await h.deliver()).toMatchObject({ status: "delivered" });
  expect(h.ctx.prompt).toHaveBeenCalledOnce();
});

it("uses a verified Codex title instead of a shared daemon rollout path", async () => {
  const h = fixture(true);
  h.screen.mockResolvedValue("\x1b[0m›\x1b[0m");
  expect(await h.deliver()).toMatchObject({ status: "delivered" });
  expect(h.ctx.prompt).toHaveBeenCalledOnce();
});

it.each(["replaced","duplicate","ambiguous","raw-only"])("refuses a %s Codex identity", async kind => {
  const h = fixture(true);
  h.screen.mockImplementation(async () => {
    if (kind === "replaced") h.row.terminal_title_stripped = "other";
    if (kind === "duplicate") h.list.mockResolvedValueOnce([h.row, { ...h.row, pane_id: "alias" }]);
    if (kind === "ambiguous") h.names.set("other", "Unique Worker");
    if (kind === "raw-only") { h.names.clear(); h.row.agent_session = { value: "s" }; }
    return "›";
  });
  expect(await h.deliver()).toMatchObject({ status: "held" });
  expect(h.ctx.prompt).not.toHaveBeenCalled();
});

it("handles ANSI suggestions without overwriting typed drafts", async () => {
  for (const [screen, status] of [
    ["\x1b[0m> \x1b[2mSuggestion\x1b[0m", "delivered"],
    ["\x1b[0m> \x1b[37mTyped\x1b[0m", "held"],
    ["> Suggestion", "held"],
  ]) {
    const h = fixture();
    h.screen.mockResolvedValue(screen!);
    expect(await h.deliver()).toMatchObject({ status });
    expect(h.ctx.prompt).toHaveBeenCalledTimes(status === "delivered" ? 1 : 0);
  }
});

it.each(["draft","blocked","replacement","aliased","new-task","moved","pending","busy","unknown-session","background"])(
  "refuses worker input after %s", async fault => {
    const h = fixture();
    h.screen.mockImplementationOnce(async () => {
      if (fault === "draft") return "> my draft";
      if (fault === "blocked") h.row.agent_status = "blocked";
      if (fault === "replacement") h.row.agent_session = { value: "other" };
      if (fault === "aliased") h.list.mockResolvedValueOnce([h.row, { ...h.row, pane_id: "second" }]);
      if (fault === "new-task") h.registry.markDispatched(h.worker.id, h.stream.id, "work", "another", 10);
      if (fault === "moved") h.registry.setAgentIdea(h.worker.id, null, "test", 5);
      if (fault === "pending") h.row.launch_pending = true;
      if (fault === "busy") h.available.mockReturnValue(false);
      if (fault === "unknown-session") h.row.agent_session = null;
      if (fault === "background") h.row.completion_seq = 4;
      return ">";
    });
    expect(await h.deliver()).toMatchObject({ status: "held" });
    expect(h.ctx.prompt).not.toHaveBeenCalled();
  });

it("leaves an ambiguous send for reconciliation and never prompts on a probe", async () => {
  const h = fixture();
  h.ctx.prompt.mockRejectedValueOnce(Error("timeout"));
  expect(await h.deliver()).toMatchObject({ status: "unknown" });
  h.fix.probe = true;
  expect(await h.deliver()).toMatchObject({ status: "unknown" });
  expect(h.ctx.prompt).toHaveBeenCalledOnce();
  expect(h.registry.messagesTo(h.worker.id)).toHaveLength(0);
});

it("prevents a revoked writer from sending after reading the screen", async () => {
  const h = fixture();
  h.screen.mockImplementationOnce(async () => { h.signal.abort(); return ">"; });
  await expect(h.deliver()).rejects.toThrow(/stale/);
  expect(h.ctx.prompt).not.toHaveBeenCalled();
});

it("queues exact app evidence before a notice and does not issue another wake on probe", async () => {
  const h = fixture();
  const notice = { idea: h.stream.id, agent: h.app.id, reviewKey: h.fix.reviewKey.replace("fix","notice") + "-1",
    text: "evidence", reviewUrl: null, probe: false, reconciledThrough: 0 };
  h.permitted.mockReturnValueOnce(false);
  expect(await h.host.deliver(notice, h.signal.signal)).toMatchObject({ status: "held" });
  h.ctx.queueCodexNotice.mockRejectedValueOnce(Error("offline"));
  expect(await h.host.deliver(notice, h.signal.signal)).toMatchObject({ status: "delivered" });
  expect(h.registry.inbox(h.app.id)).toMatchObject([{ text: "[" + notice.reviewKey + "]\nevidence" }]);
  expect(await h.host.deliver({ ...notice, probe: true }, h.signal.signal)).toMatchObject({ status: "delivered" });
  expect(h.ctx.queueCodexNotice).toHaveBeenCalledOnce();
  expect(h.ctx.sendCodexDirect).not.toHaveBeenCalled();
});
