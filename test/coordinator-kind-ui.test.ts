// Regression tests for PR #82 review finding 5b:
// IdeaMap's coordinator kind selector must not retain a stale manual pick after startCoordinator succeeds
// or after the workstream's coordinator (orch.id / orch.kind) or workstream changes.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { AgentView, WorkstreamView } from "../shared/types.ts";
import {
  coordinatorKindScope,
  effectiveCoordinatorKind,
  type CoordinatorKindPick,
} from "../web/src/coordinatorKind.ts";
import { IdeaMap } from "../web/src/IdeaMap.tsx";
import { view } from "./helpers.ts";

const T0 = 1_800_200_000_000;

function stoppedCoordinator(id: string, kind: string): AgentView {
  return view({
    id,
    key: `herdr-stopped:${id}`,
    source: "herdr",
    kind,
    title: `coord-${id}`,
    status: "stopped",
    stopped: { paneId: "w6:pE", agentSession: null, stoppedAt: T0 },
  });
}

function renderKindSelectHtml(ws: WorkstreamView, allAgents: AgentView[]): string {
  const html = renderToStaticMarkup(
    createElement(IdeaMap, {
      ws,
      ideas: [],
      rootFinding: null,
      members: [],
      allAgents,
      workstreams: [ws],
      now: T0,
      flash: () => {},
      renderOpen: (a) => createElement("button", { type: "button" }, a.title),
    }),
  );
  const match = html.match(/<select[^>]*aria-label="Coordinator kind"[^>]*>[\s\S]*?<\/select>/);
  return match?.[0] ?? "";
}

describe("IdeaMap coordinator kind pick lifecycle (Finding 5b)", () => {
  it("keeps a manual pick only for the coordinator identity it was chosen for, resetting across replacements and workstream switches", () => {
    const codexOrch = { id: "c1", kind: "codex" };
    const scope1 = coordinatorKindScope("ws1", codexOrch);

    // Default matches replaced coordinator's kind.
    expect(effectiveCoordinatorKind(null, "ws1", codexOrch)).toBe("codex");

    // User manually picks claude for c1.
    const manualPick: CoordinatorKindPick = { forScope: scope1, kind: "claude" };
    expect(effectiveCoordinatorKind(manualPick, "ws1", codexOrch)).toBe("claude");

    // Coordinator is replaced by a new row (c2, agy): stale pick no longer applies.
    expect(effectiveCoordinatorKind(manualPick, "ws1", { id: "c2", kind: "agy" })).toBe("agy-cli");

    // Coordinator is replaced by a new row of same kind (c2, codex): stale manual "claude" pick no longer overrides default "codex".
    expect(effectiveCoordinatorKind(manualPick, "ws1", { id: "c2", kind: "codex" })).toBe("codex");

    // Same id, kind changes (e.g. agy -> codex): stale pick resets.
    expect(effectiveCoordinatorKind(manualPick, "ws1", { id: "c1", kind: "agy" })).toBe("agy-cli");

    // Different workstream with no coordinator: stale pick does not bleed across workstreams.
    expect(effectiveCoordinatorKind(manualPick, "ws2", null)).toBe("claude");
    expect(effectiveCoordinatorKind(manualPick, "ws2", { id: "c1", kind: "codex" })).toBe("codex");

    // Clearing pick on successful startCoordinator returns to default.
    expect(effectiveCoordinatorKind(null, "ws1", { id: "c2", kind: "codex" })).toBe("codex");
  });

  it("renders the replaced coordinator's kind as the selected option in IdeaMap across coordinator replacements", () => {
    const main = view({ id: "main-1", key: "codex-app:main", source: "codex-app", kind: "codex", title: "Main" });
    const codexCoord = stoppedCoordinator("c1", "codex");
    const agyCoord = stoppedCoordinator("c2", "agy");

    const wsWithCodex: WorkstreamView = {
      id: "ws1",
      name: "Transport",
      mainId: main.id,
      coordinatorId: codexCoord.id,
      orchestratorId: codexCoord.id,
      threadIds: [main.id],
    };
    const codexSelect = renderKindSelectHtml(wsWithCodex, [main, codexCoord]);
    expect(codexSelect).toContain('<option value="codex" selected="">codex</option>');

    const wsWithAgy: WorkstreamView = {
      ...wsWithCodex,
      coordinatorId: agyCoord.id,
      orchestratorId: agyCoord.id,
    };
    const agySelect = renderKindSelectHtml(wsWithAgy, [main, agyCoord]);
    expect(agySelect).toContain('<option value="agy-cli" selected="">agy-cli</option>');

    const wsWithNone: WorkstreamView = {
      ...wsWithCodex,
      coordinatorId: null,
      orchestratorId: null,
    };
    const noneSelect = renderKindSelectHtml(wsWithNone, [main]);
    expect(noneSelect).toContain('<option value="claude" selected="">claude</option>');
  });

  it("wires scoped pickedKind and clears it after startCoordinator succeeds in IdeaMap.tsx", () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const src = fs.readFileSync(path.join(root, "web/src/IdeaMap.tsx"), "utf8");
    expect(src).toContain("coordinatorKindScope(ws.id, orch)");
    expect(src).toContain("effectiveCoordinatorKind(pickedKind, ws.id, orch)");
    expect(src).toMatch(/startCoordinator\(ws\.id,\s*kind\)[\s\S]*?\.then\([\s\S]*?setPickedKind\(null\)/);
  });
});
