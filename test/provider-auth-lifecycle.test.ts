import { expect, it } from "vitest";
import type { AgentView, ProviderUsage, Snapshot } from "../shared/types.ts";
import { WorkerAuthEvidence } from "../server/providerAuth.ts";
import { applyRegistry, Registry } from "../server/registry.ts";
import { finalizeKeys } from "../server/snapshot.ts";
import { herdrView } from "./helpers.ts";

const reading: ProviderUsage = { provider: "codex", plan: null, windows: [], updatedAt: null, stale: false,
  headroom: null, note: null, authError: null };
const snapshot = (agents: AgentView[]): Snapshot => ({ agents, generatedAt: 1000, health: [],
  workstreams: [{ id: "ws", name: "Build", mainId: null, threadIds: [], coordinatorId: null }] });
const record = (at: number, type = "error") => ({
  type: "event_msg", timestamp: new Date(at).toISOString(), payload: { type, codex_error_info: "unauthorized" },
});
const worker = (pane: string, id: string): AgentView => ({
  ...herdrView(pane, "codex", "shared-daemon"), session: { product: "codex", id }, id, ideaId: "ws",
});

it("uses reconciled Codex titles when two panes report the same daemon ID and rejects a mismatched title", () => {
  const reg = new Registry(":memory:");
  try {
    const raw = ["First", "Second", "Unmatched"].map((title, i) => ({
      ...herdrView("w1:p" + i, "codex", "daemon"), title: title + " | repo",
    }));
    const rows = reg.reconcile(raw, 1000, true, { codexNames: new Map([
      ["a", "First"], ["b", "Second"], ["daemon", "Some other chat"],
    ]) });
    const fin = finalizeKeys(raw, rows);
    const agents = applyRegistry(fin.views, fin.rows).map(a => ({ ...a, ideaId: "ws" }));
    expect(agents.map(a => a.session?.id)).toEqual(["a", "b", undefined]);
    expect(agents[2]!.sessionUnknown).toBe(true);
    const s = snapshot(agents);
    const evidence = new WorkerAuthEvidence(1000);
    evidence.usage(s, [reading], 1200);
    evidence.observe("codex", "daemon", record(1210), 1210);
    expect(evidence.usage(s, [reading], 1220)[0]!.authError).toBeNull();
    evidence.observe("codex", "b", record(1300), 1300);
    expect(evidence.usage(s, [reading], 1400)[0]!.authError).toContain("pane w1:p1, workstream Build");
    expect(evidence.forWorker(s, "ws", "w1:p0")).toBeNull();
    expect(evidence.forWorker(s, "ws", "w1:p1")?.provider).toBe("codex");
    expect(evidence.forWorker(s, "ws", "w1:p2")).toBeNull();
  } finally {
    reg.close();
  }
});

it.each(["indexer first", "refresh first"])("keeps the initial rejection in either poll order (%s)", order => {
  const evidence = new WorkerAuthEvidence(1000);
  const empty = snapshot([]);
  const s = snapshot([worker("w1:p1", "new")]);
  evidence.usage(empty, [reading], 1200);
  evidence.observe("codex", "new", record(1100), 1300); // backfilled before the discovery interval
  if (order === "indexer first") evidence.observe("codex", "new", record(1250), 1320);
  const first = evidence.usage(s, [reading], 1400)[0]!;
  if (order === "refresh first") {
    expect(first.authError).toBeNull();
    evidence.observe("codex", "new", record(1250), 1500);
  }
  expect(evidence.usage(s, [reading], 1500)[0]!.authError).toContain("pane w1:p1, workstream Build");
});

it("honors the stop time and worker identity across pane reuse and recovers in provider timestamp order", () => {
  const evidence = new WorkerAuthEvidence(1000);
  const a = worker("w1:p1", "a");
  const b = worker("w1:p1", "b");
  const stopped = { ...a, key: "codex:a", herdr: undefined, stopped: { paneId: "w1:p1", agentSession: "a", stoppedAt: 1200 } };
  const gone = snapshot([b]);
  const s = snapshot([stopped, b]);
  evidence.usage(snapshot([a]), [reading], 1100);
  evidence.usage(s, [reading], 1300);
  evidence.observe("codex", "a", record(1250), 1400);
  expect(evidence.usage(s, [reading], 1400)[0]!.authError).toBeNull();
  evidence.observe("codex", "a", record(1190), 1500);
  expect(evidence.usage(s, [reading], 1500)[0]!.authError).toContain("pane w1:p1");
  expect(evidence.forWorker(s, "ws", "codex:a", a.id)?.provider).toBe("codex");
  expect(evidence.forWorker(gone, "ws", "w1:p1", a.id)?.provider).toBe("codex");
  expect(evidence.forWorker(s, "ws", "w1:p1")).toBeNull();
  evidence.observe("codex", "b", record(1180, "agent_message"), 1510);
  expect(evidence.usage(s, [reading], 1520)[0]!.authError).toContain("pane w1:p1");
  evidence.observe("codex", "b", record(1530, "agent_message"), 1550);
  evidence.observe("codex", "a", record(1190), 1560); // delayed index replay
  expect(evidence.usage(s, [reading], 1600)[0]!.authError).toBeNull();
});

it("keeps an unverified retained session from owning a runtime rejection", () => {
  const evidence = new WorkerAuthEvidence(1000);
  const unknown = { ...worker("w1:p1", "retained"), sessionUnknown: true };
  const s = snapshot([unknown]);
  evidence.usage(s, [reading], 1050);
  evidence.observe("codex", "shared-daemon", record(1100), 1100);
  evidence.observe("codex", "retained", record(1100), 1100);
  expect(evidence.usage(s, [reading], 1200)[0]!.authError).toBeNull();
  expect(evidence.forWorker(s, "ws", "w1:p1")).toBeNull();
});

it("uses the registry assignment time between the unassigned-pane poll and the first worker poll", () => {
  const evidence = new WorkerAuthEvidence(1000);
  const agent = worker("w1:p1", "a");
  const assigned = snapshot([{ ...agent, dispatch: { by: "server", at: 1130 } }]);
  evidence.usage(snapshot([{ ...agent, ideaId: undefined }]), [reading], 1100);
  evidence.observe("codex", "a", record(1120), 1140);
  expect(evidence.usage(assigned, [reading], 1200)[0]!.authError).toBeNull();
  evidence.observe("codex", "a", record(1140), 1210);
  expect(evidence.usage(assigned, [reading], 1220)[0]!.authError).toContain("pane w1:p1");
});
