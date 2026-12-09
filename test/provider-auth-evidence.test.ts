import { expect, it } from "vitest";
import { WorkerAuthEvidence, usageCommandAuthError } from "../server/providerAuth.ts";
import type { ProviderUsage, Snapshot } from "../shared/types.ts";
import { herdrView } from "./helpers.ts";

const reading: ProviderUsage = {
  provider: "codex", plan: null, windows: [], updatedAt: null, stale: false, headroom: null, note: null, authError: null,
};
const session = { product: "codex" as const, id: "session" };
const worker = { ...herdrView("w1:p1", "codex", "session"), session, id: "worker", ideaId: "ws" };
const snapshot: Snapshot = { agents: [worker], generatedAt: 1000, health: [],
  workstreams: [{ id: "ws", name: "source", mainId: null, threadIds: [], coordinatorId: null }] };
const record = (at: number, type: string, info: unknown) => ({
  timestamp: new Date(at).toISOString(), type: "event_msg", payload: { type, message: "401 Unauthorized", codex_error_info: info },
});

it("accepts a typed Codex transport rejection from the bound worker and clears it on a later healthy reading", () => {
  const evidence = new WorkerAuthEvidence(1000);
  const read = (at: number, usage = reading) => evidence.usage(snapshot, [usage], at)[0]!.authError;
  read(1000);
  for (const r of [record(900, "error", "unauthorized"), record(1100, "agent_message", "unauthorized"),
    record(1100, "error", "sandbox_error"), record(1100, "error", { http_connection_failed: { http_status_code: 503 } })]) {
    evidence.observe("codex", "session", r, 1100);
    expect(read(1100)).toBeNull();
  }
  const rejection = record(1200, "error", { http_connection_failed: { http_status_code: 401 } });
  evidence.observe("codex", "session", rejection, 1200);
  expect(read(1200)).toContain("pane w1:p1, workstream source");
  expect(read(1300, { ...reading, updatedAt: 1300, windows: [{ name: "daily", usedPercent: 5, windowMinutes: 1440, resetsAt: null }] })).toBeNull();
  evidence.observe("codex", "session", rejection, 1400);
  expect(read(1400)).toBeNull();
});

it("requires a unique live worker binding and never attributes a reused pane's prior session to the new worker", () => {
  const evidence = new WorkerAuthEvidence(1000);
  const duplicate = { ...herdrView("w1:p2", "codex", "session"), session, id: "other", ideaId: "ws" };
  evidence.usage({ ...snapshot, agents: [worker, duplicate] }, [reading], 1000);
  evidence.observe("codex", "session", record(1100, "error", "unauthorized"), 1100);
  expect(evidence.usage(snapshot, [reading], 1200)[0]!.authError).toBeNull();
  evidence.observe("codex", "session", record(1150, "error", "unauthorized"), 1300);
  expect(evidence.usage(snapshot, [reading], 1300)[0]!.authError).toBeNull();
  evidence.observe("codex", "session", record(1400, "error", "unauthorized"), 1400);
  const reused = { ...snapshot, agents: [{ ...worker, session: { ...session, id: "new" }, herdr: { ...worker.herdr!, agentSession: "new" } }] };
  expect(evidence.forWorker(reused, "ws", "w1:p1")).toBeNull();
});

it("uses only the error fields of a failing usage response", () => {
  const auth = (body: unknown) => usageCommandAuthError("claude", JSON.stringify(body));
  expect(auth({ type: "result", is_error: false, result: "Not logged in" })).toBeNull();
  expect(auth({ result: "Not logged in", error: {} })).toBeNull();
  expect(auth({ type: "error", error: { message: "offline" }, metadata: "401 Unauthorized" })).toBeNull();
  expect(auth({ is_error: true, result: "Not logged in" })).toContain("Not logged in");
  expect(auth({ error: { type: "authentication_error" } })).toContain("rejected authentication");
});
