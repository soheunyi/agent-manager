import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { codexPaneSession, codexThreadNames } from "../server/codexThreads.ts";
import {
  hasSessionToken,
  healthReport,
  matchLiveResumeSession,
  coordinatorChanges,
  safeResumeSession,
  workerChanges,
  type CoordMemo,
  type WorkerMemo,
} from "../server/health.ts";
import { applyRegistry, Registry } from "../server/registry.ts";
import { finalizeKeys } from "../server/snapshot.ts";
import type { AgentView, WorkstreamView } from "../shared/types.ts";
import { herdrView, view } from "./helpers.ts";

const T0 = 1_800_000_000_000;
const temps: string[] = [];

afterEach(() => {
  while (temps.length > 0) {
    fs.rmSync(temps.pop()!, { recursive: true, force: true });
  }
});

describe("identity Step 5: explicit location in health.ts", () => {
  const ws: WorkstreamView = { id: "W", name: "am", mainId: "M", threadIds: ["M"], coordinatorId: "O" };
  const main = view({
    key: "claude-app:m",
    source: "claude-app",
    id: "M",
    app: { id: "m", model: null },
    location: { kind: "app", source: "claude-app" },
  });

  it("uses locationOf / livePaneOf for refOf, workerChanges, coordinatorChanges, and healthReport", () => {
    // Relocated pane: location says w9:p2 even though raw herdr says w1:p1.
    const orch: AgentView = {
      ...herdrView("w1:p1", "claude", "so"),
      id: "O",
      status: "working",
      location: { kind: "herdr", paneId: "w9:p2" },
    };
    const wMoved: AgentView = {
      ...herdrView("w1:p4", "agy", "sw"),
      id: "W1",
      ideaId: "W",
      ideaLabel: "builder-1",
      status: "working",
      location: { kind: "herdr", paneId: "w9:p4" },
    };
    const wUnroutable: AgentView = {
      ...herdrView("w1:p5", "agy", "sg"),
      id: "W2",
      ideaId: "W",
      ideaLabel: "builder-2",
      status: "blocked",
      location: { kind: "none" },
    };

    let memo = new Map<string, WorkerMemo>();
    let step = workerChanges(memo, [orch, main, wMoved, wUnroutable], [ws], [], 0, 4000);
    memo = step.memo;
    expect([...memo.keys()]).toEqual(["W1"]); // W2 skipped because location is none.

    const wMovedIdle: AgentView = { ...wMoved, status: "idle" };
    step = workerChanges(memo, [orch, main, wMovedIdle], [ws], [], 10, 4000);
    memo = step.memo;
    step = workerChanges(memo, [orch, main, wMovedIdle], [ws], [], 5000, 4000);
    expect(step.notices).toHaveLength(1);
    expect(step.notices[0]!.events[0]!.ref).toBe("w9:p4");

    // Suppressing coordinator's herdr location omits worker notices and stops coordinator tracking.
    const orchNoLoc: AgentView = { ...orch, location: { kind: "none" } };
    const noNotice = workerChanges(memo, [orchNoLoc, main, { ...wMoved, status: "blocked" }], [ws], [], 10_000, 4000);
    expect(noNotice.notices).toEqual([]);

    let coordMemo = new Map<string, CoordMemo>();
    const o1 = coordinatorChanges(coordMemo, [orch], [ws], 0, 4000);
    coordMemo = o1.memo;
    expect(coordMemo.has("O")).toBe(true);
    const oBlocked = coordinatorChanges(coordMemo, [{ ...orch, status: "blocked" }], [ws], 10, 4000);
    coordMemo = oBlocked.memo;
    const oEmit = coordinatorChanges(coordMemo, [{ ...orch, status: "blocked" }], [ws], 5000, 4000);
    expect(oEmit.events).toHaveLength(1);
    const oCleared = coordinatorChanges(oEmit.memo, [orchNoLoc], [ws], 6000, 4000);
    expect(oCleared.memo.size).toBe(0);

    const report = healthReport({
      ws,
      agents: [orch, main, { ...wMoved, status: "blocked" }, wUnroutable],
      workstreams: [ws],
      ideas: [],
      now: 10_000,
      oldestQueued: new Map(),
      errors: [],
    });
    expect(report.workers.find((w) => w.label === "builder-1")?.ref).toBe("w9:p4");
  });
});

describe("identity Step 5: Codex session identification via session_index.jsonl", () => {
  it("resolves missing or wrong herdr session IDs via unique thread-title match into Rule 1", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-codex-idx-"));
    temps.push(dir);
    const idxFile = path.join(dir, "session_index.jsonl");
    fs.writeFileSync(
      idxFile,
      [
        '{"id":"thread-real-1","thread_name":"Old Title"}',
        "{broken-json",
        '{"id":"thread-real-1","thread_name":"Audit Step 5"}',
        '{"id":"thread-other-9","thread_name":"Wrong Shared Daemon Thread"}',
      ].join("\n"),
    );
    const names = codexThreadNames(idxFile);

    const reg = new Registry(":memory:");

    // Missing herdr session ID resolves cleanly by title -> codex:thread-real-1.
    const missing = { ...herdrView("w8:p2", "codex", null), title: "Audit Step 5 | agent_manager" };
    const rows1 = reg.reconcile([missing], T0, true, { codexNames: names });
    const row1 = rows1.get(missing.key)!;
    expect(row1.agent_session).toBe("thread-real-1");
    expect(row1.session_unknown).toBe(0);
    const fin1 = finalizeKeys([missing], rows1);
    expect(fin1.views[0]?.key).toBe("codex:thread-real-1");
    expect(fin1.views[0]?.session).toEqual({ product: "codex", id: "thread-real-1" });
    expect(fin1.views[0]?.sessionUnknown).toBe(false);

    // A named coordinator keeps its herdr alias for display after Codex publishes its own chat title.
    const named = { ...missing, title: "orch-705-ta", herdr: { ...missing.herdr!, name: "orch-705-ta", terminalTitle: missing.title } };
    const wsWithAlias = reg.createWorkstream("705 TA", null, T0);
    reg.setCoordinator(wsWithAlias.id, row1.id);
    expect(reg.reconcile([named], T0 + 1, true, { codexNames: names }).get(named.key)?.id).toBe(row1.id);
    expect(reg.getWorkstream(wsWithAlias.id)?.coordinator_id).toBe(row1.id);
    expect(reg.get(row1.id)?.ended_at).toBeNull();
    reg.setCoordinator(wsWithAlias.id, null);

    // Wrong herdr session ID from shared daemon is overridden by unique title match and survives pane move.
    const ws = reg.createWorkstream("Core", null, T0);
    const idea = reg.addIdea(ws.id, "Idea C", "", "user", false, T0);
    reg.setAgentIdea(row1.id, idea.id, "orch-1", T0, "codex-worker");

    const wrongMoved = {
      ...herdrView("w9:p3", "codex", "thread-other-9"),
      title: "Audit Step 5 | agent_manager",
    };
    const rows2 = reg.reconcile([wrongMoved], T0 + 10, true, { codexNames: names });
    const row2 = rows2.get(wrongMoved.key)!;
    expect(row2.id).toBe(row1.id);
    expect(row2.pane_id).toBe("w9:p3");
    expect(row2.agent_session).toBe("thread-real-1");
    expect(reg.agentIdeas().get(row1.id)).toBe(idea.id);
    const fin2 = finalizeKeys([wrongMoved], rows2);
    expect(fin2.views[0]?.key).toBe("codex:thread-real-1");
  });

  it.each([undefined, "Coordinate workshop | repo"])(
    "keeps the bound Codex coordinator through a missing session with terminal title %s",
    (terminalTitle) => {
      const reg = new Registry(":memory:");
      const pane = herdrView("w1:p5", "codex", "new-session");
      const named = { ...pane, title: "coord-workshop", herdr: { ...pane.herdr!, name: "coord-workshop" } };
      const codexNames = new Map([["old-session", "Coordinate workshop"]]);
      const bound = reg.reconcile([named], T0, true, { codexNames }).get(named.key)!;
      expect(bound.agent_session).toBe("new-session");
      const ws = reg.createWorkstream("Workshop", null, T0);
      reg.setCoordinator(ws.id, bound.id);

      // After boot, Codex indexes the fresh chat under the same title as its predecessor.
      codexNames.set("new-session", "Coordinate workshop");
      for (const [i, agentSession] of [null, "new-session"].entries()) {
        const scan = { ...named, herdr: { ...named.herdr, agentSession, terminalTitle } };
        const rows = reg.reconcile([scan], T0 + i + 1, true, { codexNames });
        expect(rows.get(scan.key)).toMatchObject({ id: bound.id, agent_session: "new-session", session_unknown: 0 });
        expect(reg.getWorkstream(ws.id)?.coordinator_id).toBe(bound.id);
        expect(reg.get(bound.id)?.ended_at).toBeNull();
      }
    },
  );

  it("keeps ambiguous or contradicted Codex panes at pane:<id> without guessing", () => {
    const names = new Map([
      ["t-dup-1", "Duplicate Name"],
      ["t-dup-2", "Duplicate Name"],
      ["t-twin", "Twin Panes"],
      ["t-wrong", "Wrong Daemon Thread"],
    ]);

    const reg = new Registry(":memory:");
    const dupIndexTitle = { ...herdrView("w1:p1", "codex", "t-dup-1"), title: "Duplicate Name | repo" };
    const twinA = { ...herdrView("w1:p2", "codex", null), title: "Twin Panes | repo-a" };
    const twinB = { ...herdrView("w1:p3", "codex", "t-twin"), title: "Twin Panes | repo-b" };
    const wrongUnindexed = { ...herdrView("w1:p4", "codex", "t-wrong"), title: "Brand New Chat | repo" };

    const all = [dupIndexTitle, twinA, twinB, wrongUnindexed];
    expect(codexPaneSession(dupIndexTitle, all, names).status).toBe("ambiguous");
    expect(codexPaneSession(twinA, all, names).status).toBe("ambiguous");
    expect(codexPaneSession(twinB, all, names).status).toBe("ambiguous");
    expect(codexPaneSession(wrongUnindexed, all, names).status).toBe("mismatch");

    const rows = reg.reconcile(all, T0, true, { codexNames: names });
    const fin = finalizeKeys(all, rows);
    const applied = applyRegistry(fin.views, fin.rows);
    expect(applied.map((a) => [a.herdr?.paneId, a.key, a.sessionUnknown])).toEqual([
      ["w1:p1", "pane:w1:p1", true],
      ["w1:p2", "pane:w1:p2", true],
      ["w1:p3", "pane:w1:p3", true],
      ["w1:p4", "pane:w1:p4", true],
    ]);

    // If a row previously recorded a contradicted daemon session (before index updated), reconcile heals it to pane:<id>.
    const staleWrongNames = new Map<string, string>();
    const preIndex = { ...herdrView("w2:p1", "codex", "t-wrong"), title: "Brand New Chat | repo" };
    const rPre = reg.reconcile([preIndex], T0 + 10, true, { codexNames: staleWrongNames });
    expect(rPre.get(preIndex.key)?.agent_session).toBe("t-wrong");

    const rHealed = reg.reconcile([preIndex], T0 + 20, true, { codexNames: names });
    expect(rHealed.get(preIndex.key)?.agent_session).toBeNull();
    expect(finalizeKeys([preIndex], rHealed).views[0]?.key).toBe("pane:w2:p1");
  });
});

describe("identity Step 5: stopped worker live-pane duplicate check (pE/pF & stale/negative)", () => {
  const UUID_PE = "2bea1abd-864c-486c-87a5-37ae15f0560b";
  const ws: WorkstreamView = { id: "W", name: "am", mainId: "M", threadIds: ["M"], coordinatorId: "O" };
  const orch = { ...herdrView("w8:p1", "claude", "so"), id: "O", location: { kind: "herdr" as const, paneId: "w8:p1" } };

  const stoppedAgy = (pane: string | null, session: string | null, label = "builder-p4", extra: Partial<AgentView> = {}): AgentView => {
    const { herdr: _h, ...rest } = herdrView(pane ?? "w8:p4", "agy");
    return {
      ...rest,
      id: `stopped-${label}`,
      key: session ? `agy-cli:${session}` : `herdr-stopped:${label}`,
      status: "stopped",
      ideaId: ws.id,
      ideaLabel: label,
      location: { kind: "none" },
      stopped: { paneId: pane, agentSession: session, stoppedAt: T0 },
      ...extra,
    };
  };

  it("reproduces the w8:pE / w8:pF incident: names live w8:pE (--conversation=<uuid>) and recommends reassignment instead of revival", () => {
    const dead = stoppedAgy("w8:p4", UUID_PE, "step5-worker");
    // Unlinked live pane w8:pE omits herdr session, has terminal title "agy --conversation=<uuid>".
    const livePE: AgentView = {
      ...herdrView("w8:pE", "agy", null),
      id: "live-pE",
      key: "pane:w8:pE",
      title: `agy --conversation=${UUID_PE}`,
      session: null,
      sessionUnknown: true,
      location: { kind: "herdr", paneId: "w8:pE" },
    };

    const report = healthReport({
      ws,
      agents: [orch, dead, livePE],
      workstreams: [ws],
      ideas: [],
      now: T0 + 1000,
      oldestQueued: new Map(),
      errors: [],
    });

    const w = report.workers.find((x) => x.ref === "w8:p4")!;
    expect(w.resume).toBeNull();
    expect(w).toMatchObject({ existingPane: "w8:pE", status: "stopped" });

    const prob = report.problems.find((p) => p.kind === "worker-stopped")!;
    expect(prob.detail).toContain("w8:pE");
    expect(prob.detail).toContain(UUID_PE);
    expect(prob.detail).toMatch(/do not revive/i);
    expect(prob.detail).toMatch(/Reassign w8:pE/i);
    expect(prob.detail).toContain('label ("step5-worker")');
    expect(prob.detail).not.toContain("herdr agent start");
  });

  it("detects live session matches (including launchArgsByPane and Codex title-verified sessions)", () => {
    // Match via explicit launchArgsByPane even when title was renamed and kind is briefly unknown.
    const dead = stoppedAgy("w8:p4", UUID_PE, "impl-args");
    const bootingPane: AgentView = {
      ...herdrView("w8:pE", "unknown", null),
      id: "live-boot",
      key: "pane:w8:pE",
      title: "worker",
      session: null,
      location: { kind: "herdr", paneId: "w8:pE" },
    };
    const rArgs = healthReport({
      ws,
      agents: [orch, dead, bootingPane],
      workstreams: [ws],
      ideas: [],
      now: T0,
      oldestQueued: new Map(),
      errors: [],
      launchArgsByPane: new Map([["w8:pE", ["agy", `--conversation=${UUID_PE}`, "--model", "gemini-4-hydrogen-medium"]]]),
    });
    expect(rArgs.workers.find((w) => w.ref === "w8:p4")).toMatchObject({ resume: null, existingPane: "w8:pE" });
    expect(rArgs.problems.find((p) => p.kind === "worker-stopped")?.detail).toContain("w8:pE");

    // Match via Codex verified session resolved from session_index.jsonl even when live pane lacks session field.
    const names = new Map([["codex-sid-1", "Refactor Auth"]]);
    const deadCodex = stoppedAgy("w2:p1", "codex-sid-1", "codex-worker", {
      kind: "codex",
      key: "codex:codex-sid-1",
      title: "Refactor Auth | agent_manager",
    });
    const liveCodex: AgentView = {
      ...herdrView("w2:p9", "codex", null),
      id: "live-codex",
      key: "pane:w2:p9",
      session: null,
      title: "Refactor Auth | agent_manager",
      location: { kind: "herdr", paneId: "w2:p9" },
    };
    const m = matchLiveResumeSession(deadCodex, [orch, deadCodex, liveCodex], names);
    expect(m).toEqual({ kind: "unique", pane: "w2:p9", via: ["session"] });

    // Two live Codex panes sharing the stopped worker's thread title triggers explicit ambiguity.
    const liveCodexTwin: AgentView = {
      ...herdrView("w2:pA", "codex", null),
      id: "live-codex-2",
      key: "pane:w2:pA",
      session: null,
      title: "Refactor Auth | agent_manager",
      location: { kind: "herdr", paneId: "w2:pA" },
    };
    const mAmbig = matchLiveResumeSession(deadCodex, [orch, deadCodex, liveCodex, liveCodexTwin], names);
    expect(mAmbig.kind).toBe("ambiguous");
    if (mAmbig.kind === "ambiguous") {
      expect(mAmbig.panes).toEqual(["w2:p9", "w2:pA"]);
    }
  });

  it("handles ambiguous live evidence explicitly (multiple panes and conflicting active session)", () => {
    const dead = stoppedAgy("w8:p4", UUID_PE, "ambig-label");
    const livePE: AgentView = {
      ...herdrView("w8:pE", "agy", null),
      id: "live-pE",
      title: `agy --conversation=${UUID_PE}`,
      session: null,
      location: { kind: "herdr", paneId: "w8:pE" },
    };
    const livePG: AgentView = {
      ...herdrView("w8:pG", "agy", UUID_PE),
      id: "live-pG",
      key: `agy-cli:${UUID_PE}`,
      session: { product: "agy-cli", id: UUID_PE },
      location: { kind: "herdr", paneId: "w8:pG" },
    };

    const multi = healthReport({
      ws,
      agents: [orch, dead, livePE, livePG],
      workstreams: [ws],
      ideas: [],
      now: T0,
      oldestQueued: new Map(),
      errors: [],
    });
    expect(multi.workers.find((w) => w.ref === "w8:p4")).toMatchObject({
      resume: null,
      candidatePanes: ["w8:pE", "w8:pG"],
    });
    const multiDetail = multi.problems.find((p) => p.kind === "worker-stopped")!.detail;
    expect(multiDetail).toMatch(/ambiguous/i);
    expect(multiDetail).toContain("w8:pE");
    expect(multiDetail).toContain("w8:pG");
    expect(multiDetail).toMatch(/Do not revive/i);

    // Single live pane launched with `--conversation=<UUID_PE>` now reports another verified session.
    const liveSwitched: AgentView = {
      ...livePE,
      session: { product: "agy-cli", id: "newer-chat-999" },
    };
    const conflict = matchLiveResumeSession(dead, [orch, dead, liveSwitched], new Map());
    expect(conflict.kind).toBe("ambiguous");
    if (conflict.kind === "ambiguous") {
      expect(conflict.panes).toEqual(["w8:pE"]);
      expect(conflict.detail).toContain("w8:pE");
      expect(conflict.detail).toContain("newer-chat-999");
      expect(conflict.detail).toContain(UUID_PE);
    }
  });

  it("rejects stale and negative cases without suppressing normal revival", () => {
    expect(hasSessionToken(`agy --conversation=${UUID_PE}`, UUID_PE)).toBe(true);
    expect(hasSessionToken(`agy --conversation=${UUID_PE}-suffix`, UUID_PE)).toBe(false);
    expect(hasSessionToken(`agy --conversation=prefix-${UUID_PE}`, UUID_PE)).toBe(false);
    expect(hasSessionToken("agy --conversation=", UUID_PE)).toBe(false);
    expect(hasSessionToken(`agy --model=${UUID_PE}`, UUID_PE)).toBe(false);
    expect(hasSessionToken(`/tmp/logs/${UUID_PE}/out.txt`, UUID_PE)).toBe(false);
    expect(hasSessionToken("agy --conversation=conv-10", "conv-1")).toBe(false);

    const dead = stoppedAgy("w8:p4", UUID_PE, "normal-worker");
    const staleStoppedTwin = stoppedAgy("w8:pE", UUID_PE, "old-twin", {
      title: `agy --conversation=${UUID_PE}`,
    });
    const appTwin = view({
      key: `agy-app:${UUID_PE}`,
      source: "agy-app",
      kind: "agy",
      id: "app-twin",
      app: { id: UUID_PE, model: null },
      location: { kind: "app", source: "agy-app" },
    });
    const substringPane: AgentView = {
      ...herdrView("w8:p9", "agy", null),
      id: "sub-pane",
      title: `agy --conversation=${UUID_PE}-2`,
      session: null,
      location: { kind: "herdr", paneId: "w8:p9" },
    };
    const wrongProductPane: AgentView = {
      ...herdrView("w8:pA", "claude", UUID_PE),
      id: "claude-pane",
      session: { product: "claude", id: UUID_PE },
      location: { kind: "herdr", paneId: "w8:pA" },
    };
    const suppressedPane: AgentView = {
      ...herdrView("w8:pB", "agy", UUID_PE),
      id: "no-loc",
      session: { product: "agy-cli", id: UUID_PE },
      location: { kind: "none" },
    };

    const res = healthReport({
      ws,
      agents: [orch, dead, staleStoppedTwin, appTwin, substringPane, wrongProductPane, suppressedPane],
      workstreams: [ws],
      ideas: [],
      now: T0,
      oldestQueued: new Map(),
      errors: [],
    });
    const workerRow = res.workers.find((w) => w.ref === "w8:p4")!;
    expect(workerRow.resume).toBe(`agy --conversation ${UUID_PE}`);
    expect(workerRow).not.toHaveProperty("existingPane");
    expect(res.problems.find((p) => p.agent === "w8:p4")?.detail).toContain(`revive it once with: agy --conversation ${UUID_PE}`);

    // Unreliable Codex shared-daemon ID on a live pane whose index title disagrees does NOT trigger a false match,
    // and stopped Codex worker without safeResumeSession match returns "none".
    const names = new Map([
      ["codex-sid-real", "True Thread"],
      ["codex-sid-other", "Other Thread"],
    ]);
    const deadCodexReal = stoppedAgy("w3:p1", "codex-sid-real", "real", {
      kind: "codex",
      title: "True Thread | repo",
    });
    const liveCodexSpoof: AgentView = {
      ...herdrView("w3:p9", "codex", "codex-sid-real"),
      id: "spoof",
      title: "Other Thread | repo",
      location: { kind: "herdr", paneId: "w3:p9" },
    };
    expect(matchLiveResumeSession(deadCodexReal, [orch, deadCodexReal, liveCodexSpoof], names)).toEqual({ kind: "none" });

    const deadCodexUnverified = stoppedAgy("w3:p2", "codex-sid-real", "unverified", {
      kind: "codex",
      title: "Mismatch Title | repo",
    });
    expect(safeResumeSession(deadCodexUnverified, names)).toBeNull();
    const liveCodexReal: AgentView = {
      ...herdrView("w3:p8", "codex", "codex-sid-real"),
      id: "real-live",
      title: "True Thread | repo",
      session: { product: "codex", id: "codex-sid-real" },
      location: { kind: "herdr", paneId: "w3:p8" },
    };
    expect(matchLiveResumeSession(deadCodexUnverified, [orch, deadCodexUnverified, liveCodexReal], names)).toEqual({ kind: "none" });
  });
});
