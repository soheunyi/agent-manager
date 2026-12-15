import { describe, expect, it } from "vitest";
import { WorkerMetrics, workerMetricsRoute } from "../server/workerMetrics.ts";
import { herdrView } from "./helpers.ts";
import type { Snapshot, AgentView } from "../shared/types.ts";

const sid = "private-session";
function worker(kind = "claude"): AgentView {
  return { ...herdrView("pane", kind, sid), id: "A", ideaId: "idea", dispatch: { by: "server", at: 1 },
    session: { product: kind === "agy" ? "agy-cli" : kind, id: sid }, title: "private title", status: "working" };
}
function tick(generatedAt: number, ...agents: AgentView[]): Snapshot {
  return { generatedAt, agents, health: [
    { source: "registry", ok: true, error: null, count: 1 },
    { source: "herdr", ok: true, error: null, count: 1 },
  ] };
}
function start(kind = "claude") {
  const metrics = new WorkerMetrics();
  const a = worker(kind);
  metrics.assigned(a, "workstream", "idea", 100);
  const latest = () => metrics.report().rows[0]!;
  return { metrics, a, latest };
}
function claude(at: number) {
  return { type: "assistant", timestamp: new Date(at).toISOString(), sessionId: sid,
    message: { content: "private reply", usage: { input_tokens: 3, output_tokens: 9, cache_read_input_tokens: 4,
      cache_creation_input_tokens: 6 } } };
}

describe("process-local worker observations", () => {
  it("uses observed transitions, not assignment, notice or read time, and separates reuse", () => {
    const { a, metrics, latest } = start();
    metrics.refresh(tick(120, { ...a, status: "idle" }));
    metrics.refresh(tick(200, a));
    metrics.record("claude", sid, claude(230), 240);
    metrics.record("claude", sid, claude(230), 250);
    metrics.refresh(tick(700, { ...a, status: "done" }));
    expect(latest()).toMatchObject({ observedWorkingMs: 500, firstWorkingAt: 200, state: "quiet",
      sessionSample: { at: 230, inputIncludingCache: 13, output: 9, cacheRead: 4 } });
    metrics.assigned(a, "workstream", "idea", 800);
    metrics.refresh(tick(850, a));
    metrics.record("claude", sid, claude(230), 900);
    metrics.refresh(tick(970, { ...a, status: "idle" }));
    expect(latest()).toMatchObject({ observedWorkingMs: 120, sequence: 2, sessionSample: null });
    expect(metrics.report().rows[1]?.observedWorkingMs).toBe(500);
    expect(JSON.stringify(metrics.report())).not.toContain("private");
  });

  it.each(["blocked", "stopped"] as const)("retains first sight %s without claiming completion", status => {
    const { a, metrics, latest } = start();
    metrics.refresh(tick(105, { ...a, status }));
    metrics.refresh(tick(140, a));
    expect(latest()).toMatchObject({ state: status, firstWorkingAt: null, observedWorkingMs: null });
  });

  it("does not merge assignments across a reused pane, session, identity change or restart", () => {
    const { a, metrics, latest } = start();
    metrics.refresh(tick(101, a));
    metrics.assigned(a, "workstream", "idea", 110);
    expect(metrics.report().rows[1]).toMatchObject({ state: "superseded", observedWorkingMs: null });
    metrics.refresh(tick(120, { ...a, id: "other" }));
    expect(latest().state).toBe("unverified");
    const restarted = new WorkerMetrics();
    restarted.refresh(tick(140, a));
    expect(restarted.report().rows).toEqual([]);
  });

  it.each(["session", "unknown", "unassigned", "different idea", "duplicate", "no worker"])("rejects %s", reason => {
    const { a, metrics, latest } = start();
    metrics.refresh(tick(104, a));
    metrics.record("claude", sid, claude(105), 106);
    const s = tick(120, a);
    if (reason === "session") a.herdr!.agentSession = "changed";
    if (reason === "unknown") a.sessionUnknown = true;
    if (reason === "unassigned") delete a.dispatch;
    if (reason === "different idea") a.ideaId = "other";
    if (reason === "duplicate") s.agents.push({ ...a, id: "B", sessionUnknown: true, session: null });
    if (reason === "no worker") s.agents = [];
    metrics.refresh(s);
    expect(latest()).toMatchObject({ state: "unverified", sessionSample: null, observedWorkingMs: null });
  });

  it.each(["clock", "sleep", "unavailable"])("censors observation gaps on %s", gap => {
    const { a, metrics, latest } = start();
    metrics.refresh(tick(200, a));
    const s = tick(gap === "clock" ? 190 : gap === "sleep" ? 35_000 : 300, a);
    if (gap === "unavailable") s.health[0]!.ok = false;
    metrics.refresh(s);
    metrics.refresh(tick(36_000, { ...a, status: "idle" }));
    expect(latest()).toMatchObject({ state: "gap", observedWorkingMs: null });
  });

  it("keeps the newest Codex request gauge only, without adding cached or cumulative tokens", () => {
    const { a, metrics, latest } = start("codex");
    metrics.refresh(tick(110, a));
    const usage = { type: "event_msg", timestamp: new Date(120).toISOString(), payload: { type: "token_count", info: {
      last_token_usage: { input_tokens: 50, cached_input_tokens: 45, output_tokens: 8 },
      total_token_usage: { input_tokens: 10000 } } } };
    metrics.record("codex", sid, usage, 200);
    metrics.record("codex", sid, usage, 220);
    expect(latest().sessionSample).toEqual({ at: 120, inputIncludingCache: 50, cacheRead: 45, output: 8 });
  });

  it("skips sidechains, mismatched, synthetic, malformed, out-of-window and cross-provider samples", () => {
    const { a, metrics, latest } = start();
    metrics.refresh(tick(110, a));
    for (const record of [claude(99), claude(500), { ...claude(111), isSidechain: true },
      { ...claude(120), sessionId: "wrong" }, { ...claude(120), isApiErrorMessage: true },
      { ...claude(120), message: { ...claude(120).message, model: "<synthetic>" } },
      { ...claude(120), message: { usage: { input_tokens: -8 } } }]) metrics.record("claude", sid, record, 130);
    metrics.record("codex", sid, claude(120), 130);
    expect(latest().sessionSample).toBeNull();
  });

  it("bounds history and keeps the current observation when older rows share its owner", () => {
    const { a, metrics, latest } = start("agy");
    for (let i = 1; i < 300; i++) metrics.assigned(a, "workstream", "idea", i + 100);
    metrics.refresh(tick(401, a));
    metrics.refresh(tick(450, { ...a, status: "idle" }));
    expect(metrics.report().rows).toHaveLength(256);
    expect(latest()).toMatchObject({ sequence: 300, observedWorkingMs: 49, sessionSample: null });
  });
});

it("serves local metrics only to a desktop bearer GET, with no query-token fallback", () => {
  const { metrics } = start();
  const url = new URL("http://localhost/api/worker-runs?token=fixture");
  const request = (auth?: string, method = "GET") => workerMetricsRoute(metrics, url, method, auth, "fixture");
  expect(request()?.status).toBe(401);
  expect(request("Bearer wrong")?.status).toBe(401);
  expect(request("Bearer fixture", "DELETE")?.status).toBe(405);
  expect(request("Bearer fixture")).toEqual({ status: 200, body: metrics.report() });
  url.pathname = "/phone/api/worker-runs";
  expect(request("Bearer fixture")).toBeNull();
});

it("censors an interrupted observer without disrupting the next assignment", () => {
  const { a, metrics, latest } = start();
  metrics.refresh(tick(105, a));
  metrics.interrupt();
  expect(latest().state).toBe("gap");
  metrics.assigned(a, "workstream", "idea", 150);
  metrics.refresh(tick(160, a));
  expect(latest().state).toBe("working");
});

it("ignores a pre-assignment refresh and a slow poll finishing after a newer working sample", () => {
  const a = worker(), m = new WorkerMetrics();
  const pre = m.beginPoll();
  m.assigned(a, "workstream", "idea", 101);
  m.refresh(tick(100), pre);
  const slow = m.beginPoll();
  m.refresh(tick(120, a), m.beginPoll());
  m.record("claude", sid, claude(125), 126);
  m.refresh(tick(115), slow);
  m.interrupt(pre);
  m.refresh(tick(200, { ...a, status: "done" }));
  expect(m.report().rows[0]).toMatchObject({ state: "quiet", observedWorkingMs: 80, sessionSample: { at: 125 } });
});

it("accepts registry-verified Codex IDs without a raw hook but refuses conflicting raw values", () => {
  const a = worker("codex");
  a.herdr!.agentSession = null;
  const m = new WorkerMetrics();
  m.assigned(a, "workstream", "idea", 110);
  m.refresh(tick(115, a));
  expect(m.report().rows[0]?.state).toBe("working");
  a.herdr!.agentSession = "conflicting";
  m.refresh(tick(130, a));
  expect(m.report().rows[0]?.state).toBe("unverified");
});

it.each(["pane", "agent", "ambiguous", "late"])("does not adopt an unsafe late session on %s drift", change => {
  const a = worker();
  const m = new WorkerMetrics();
  const unknown = { ...a, session: null, sessionUnknown: true, herdr: { ...a.herdr!, agentSession: null } };
  m.assigned(unknown, "workstream", "idea", 110);
  m.refresh(tick(115, unknown));
  expect(m.report().rows[0]?.state).toBe("waiting");
  if (change === "pane") a.herdr!.paneId = "other";
  if (change === "agent") a.id = "other";
  m.refresh(tick(change === "late" ? 30110 : 120, a, ...(change === "ambiguous" ? [{ ...a, id: "B" }] : [])));
  expect(m.report().rows[0]?.state).toBe("unverified");
});
