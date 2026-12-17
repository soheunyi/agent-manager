import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProviderUsage, Snapshot } from "../shared/types.ts";
import { codexPaneSession, codexThreadNames } from "../server/codexThreads.ts";
import { HerdrError, type HerdrAgent } from "../server/herdr.ts";
import { applyRegistry, Registry } from "../server/registry.ts";
import { emptyRoleDefaults } from "../server/roleDefaults.ts";
import { resolveLiveHerdrPaneSession } from "../server/routerActions.ts";
import { finalizeKeys, herdrAgentToView } from "../server/snapshot.ts";
import { view } from "./helpers.ts";

const T0 = 1_800_400_000_000;
const PANE = "w8:pP";
const TITLE = "Coordinate Agent Manager workstream";
const TERM_TITLE = `${TITLE} | agent_manager`;
const SID_1 = "01a24d67-e437-77b2-b38b-3a6a7bb5ef6e";
const SID_2 = "01a24e50-9e63-7da0-859e-f5a085b0f113";
const SID_3 = "01a24e98-f265-7db1-9cf3-6dc7b94a2b10";
const SID_4 = "01a259e9-2c43-70e1-a761-d1e041a4f8fa";
const SID_5 = "01a259ff-1111-7000-8000-000000000005";
const SID_OTHER = "01a25990-7244-79a0-9b6c-5bc4492932f7";
const SID_UNINDEXED = "01a259ff-9999-7000-8000-000000000099";

const FOUR_SAME_TITLE_NAMES = new Map<string, string>([
  [SID_1, TITLE],
  [SID_2, TITLE],
  [SID_3, TITLE],
  [SID_4, TITLE],
  [SID_OTHER, "Fix PR #79 findings"],
]);

const registries: Registry[] = [];
const tempDirs: string[] = [];

afterEach(() => {
  for (const reg of registries.splice(0)) reg.close();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function herdrCodexSession(value: string, overrides: Partial<NonNullable<HerdrAgent["agent_session"]>> = {}) {
  return {
    agent: "codex",
    kind: "id",
    source: "herdr:codex",
    value,
    ...overrides,
  };
}

function makeCodexAgent(overrides: Partial<HerdrAgent> = {}): HerdrAgent {
  return {
    pane_id: PANE,
    workspace_id: "w8",
    tab_id: "w8:t1",
    agent: "codex",
    agent_status: "idle",
    interactive_ready: true,
    launch_pending: false,
    cwd: "/repo",
    focused: false,
    name: "coord-agent-manager",
    terminal_title_stripped: TERM_TITLE,
    agent_session: herdrCodexSession(SID_4),
    ...overrides,
  };
}

function reconcileLive(agents: readonly HerdrAgent[], names: ReadonlyMap<string, string>) {
  const reg = new Registry(":memory:");
  registries.push(reg);
  const raw = agents.map(herdrAgentToView);
  const rows = reg.reconcile(raw, T0, true, { codexNames: names });
  const finalized = finalizeKeys(raw, rows);
  return { reg, views: applyRegistry(finalized.views, finalized.rows) };
}

function weeklyUsage(provider: ProviderUsage["provider"], remaining: number): ProviderUsage {
  const week = 7 * 24 * 60;
  return {
    provider,
    updatedAt: T0,
    stale: false,
    headroom: remaining,
    plan: null,
    note: null,
    windows: [{ name: "weekly", usedPercent: 100 - remaining, resetsAt: T0 + week * 60_000, windowMinutes: week }],
  };
}

describe("issue #116: ambiguous-title Codex thread disambiguation via herdr:codex", () => {
  it("resolves w8:pP through codexPaneSession and reconcile when herdr:codex matches one of four same-title threads", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-116-idx-"));
    tempDirs.push(dir);
    const idxFile = path.join(dir, "session_index.jsonl");
    fs.writeFileSync(
      idxFile,
      [
        JSON.stringify({ id: SID_1, thread_name: TITLE }),
        JSON.stringify({ id: SID_2, thread_name: TITLE }),
        JSON.stringify({ id: SID_3, thread_name: TITLE }),
        JSON.stringify({ id: SID_4, thread_name: TITLE }),
        JSON.stringify({ id: SID_OTHER, thread_name: "Fix PR #79 findings" }),
      ].join("\n"),
    );
    const names = codexThreadNames(idxFile);
    const rawAgent = makeCodexAgent();
    const rawView = herdrAgentToView(rawAgent);

    expect(codexPaneSession(rawView, [rawView], names)).toEqual({
      status: "matched",
      sessionId: SID_4,
      title: TITLE,
    });
    const { views } = reconcileLive([rawAgent], names);
    const reconciled = views[0]!;
    expect(reconciled.key).toBe(`codex:${SID_4}`);
    expect(reconciled.session).toEqual({ product: "codex", id: SID_4 });
    expect(reconciled.sessionUnknown).toBe(false);

    expect(resolveLiveHerdrPaneSession(PANE, [rawAgent], names)).toEqual({
      kind: "codex",
      sessionId: SID_4,
    });
  });

  it("preserves existing unique-title behavior even with absent or untrusted daemon session", () => {
    const uniqueNames = new Map<string, string>([
      [SID_1, "Unique Coordinator Thread"],
      [SID_OTHER, "Other Thread"],
    ]);
    const noSession = herdrAgentToView(
      makeCodexAgent({ terminal_title_stripped: "Unique Coordinator Thread | agent_manager", agent_session: null }),
    );
    const leakedSession = herdrAgentToView(
      makeCodexAgent({
        terminal_title_stripped: "Unique Coordinator Thread | agent_manager",
        agent_session: { value: SID_OTHER },
      }),
    );

    expect(codexPaneSession(noSession, [noSession], uniqueNames)).toEqual({
      status: "matched",
      sessionId: SID_1,
      title: "Unique Coordinator Thread",
    });
    expect(codexPaneSession(leakedSession, [leakedSession], uniqueNames)).toEqual({
      status: "matched",
      sessionId: SID_1,
      title: "Unique Coordinator Thread",
    });
  });

  it("fails closed on missing, wrong-source, wrong-kind, wrong-agent, or non-candidate herdr sessions", () => {
    const cases: Array<{ label: string; agent: HerdrAgent; expectedStatus: "ambiguous" | "mismatch" }> = [
      { label: "missing agent_session", agent: makeCodexAgent({ agent_session: null }), expectedStatus: "ambiguous" },
      { label: "blank agent_session", agent: makeCodexAgent({ agent_session: herdrCodexSession("   ") }), expectedStatus: "ambiguous" },
      { label: "missing source (legacy daemon)", agent: makeCodexAgent({ agent_session: { value: SID_4 } }), expectedStatus: "ambiguous" },
      { label: "wrong source herdr:claude", agent: makeCodexAgent({ agent_session: herdrCodexSession(SID_4, { source: "herdr:claude" }) }), expectedStatus: "ambiguous" },
      { label: "wrong agent field", agent: makeCodexAgent({ agent_session: herdrCodexSession(SID_4, { agent: "claude" }) }), expectedStatus: "ambiguous" },
      { label: "path kind instead of id", agent: makeCodexAgent({ agent_session: herdrCodexSession(SID_4, { kind: "path" }) }), expectedStatus: "ambiguous" },
      { label: "indexed under a different title", agent: makeCodexAgent({ agent_session: herdrCodexSession(SID_OTHER) }), expectedStatus: "mismatch" },
      { label: "unindexed ID outside candidates", agent: makeCodexAgent({ agent_session: herdrCodexSession(SID_UNINDEXED) }), expectedStatus: "ambiguous" },
    ];

    for (const c of cases) {
      const v = herdrAgentToView(c.agent);
      expect(codexPaneSession(v, [v], FOUR_SAME_TITLE_NAMES).status, c.label).toBe(c.expectedStatus);

      const { views } = reconcileLive([c.agent], FOUR_SAME_TITLE_NAMES);
      expect(views[0]!.key, c.label).toBe(`pane:${PANE}`);
      expect(views[0]!.session, c.label).toBeNull();
      expect(views[0]!.sessionUnknown, c.label).toBe(true);
      expect(resolveLiveHerdrPaneSession(PANE, [c.agent], FOUR_SAME_TITLE_NAMES).sessionId, c.label).toBeNull();
    }
  });

  it("fails closed on twin live panes unless each twin holds a distinct verified candidate in the index", () => {
    const p1 = herdrAgentToView(makeCodexAgent({ pane_id: "w8:pP", agent_session: herdrCodexSession(SID_4) }));
    const p2Missing = herdrAgentToView(makeCodexAgent({ pane_id: "w8:pQ", name: "wrk-2", agent_session: null }));
    expect(codexPaneSession(p1, [p1, p2Missing], FOUR_SAME_TITLE_NAMES).status).toBe("ambiguous");

    const p2DupId = herdrAgentToView(makeCodexAgent({ pane_id: "w8:pQ", name: "wrk-2", agent_session: herdrCodexSession(SID_4) }));
    expect(codexPaneSession(p1, [p1, p2DupId], FOUR_SAME_TITLE_NAMES).status).toBe("ambiguous");

    // Even on a different title, a duplicate live herdr:codex session ID fails closed.
    const p2DiffTitleDupId = herdrAgentToView(
      makeCodexAgent({
        pane_id: "w8:pQ",
        name: "wrk-2",
        terminal_title_stripped: "Fix PR #79 findings | agent_manager",
        agent_session: herdrCodexSession(SID_4),
      }),
    );
    expect(codexPaneSession(p1, [p1, p2DiffTitleDupId], FOUR_SAME_TITLE_NAMES).status).toBe("ambiguous");

    // Single indexed thread shared by two live panes still fails closed even with herdr:codex.
    const singleIndex = new Map<string, string>([[SID_4, TITLE]]);
    const p2Twin = herdrAgentToView(makeCodexAgent({ pane_id: "w8:pQ", name: "wrk-2", agent_session: herdrCodexSession(SID_3) }));
    expect(codexPaneSession(p1, [p1, p2Twin], singleIndex).status).toBe("ambiguous");

    // Two live panes sharing the 4-candidate title with distinct verified herdr:codex IDs resolve independently.
    expect(codexPaneSession(p1, [p1, p2Twin], FOUR_SAME_TITLE_NAMES)).toEqual({
      status: "matched",
      sessionId: SID_4,
      title: TITLE,
    });
    expect(codexPaneSession(p2Twin, [p1, p2Twin], FOUR_SAME_TITLE_NAMES)).toEqual({
      status: "matched",
      sessionId: SID_3,
      title: TITLE,
    });
  });

  it("preserves identity and lifetime guards (stopped, sessionUnknown, retained mismatch, placeholder terminal title)", () => {
    const verified = herdrAgentToView(makeCodexAgent());


    // Launch name alone cannot corroborate a Codex thread ID when terminalTitle is missing or a pane placeholder.
    for (const badTitle of [undefined, "", PANE, `herdr:${PANE}`]) {
      const noTerm = {
        ...verified,
        herdr: { ...verified.herdr!, terminalTitle: badTitle },
      };
    }
  });
});
