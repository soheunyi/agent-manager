import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { placeIndex } from "../shared/places.ts";
import type { AgentView, IdeaView } from "../shared/types.ts";
import { activityMetadata } from "../web/src/format.ts";
import { ideaLine, type World } from "../web/src/overview/model.ts";
import { sessionGroups } from "../web/src/overview/sessions.ts";
import { SessionSheet } from "../web/src/overview/SessionSheet.tsx";
import { view } from "./helpers.ts";

const worldOf = (agents: AgentView[]): World => ({ agents, workstreams: [], ideas: [], places: placeIndex(agents, [], []), held: [], now: 10 });

/** What All sessions says about each chat: its row, and where it runs in its sheet. */
function sessions(agents: AgentView[]) {
  const world = worldOf(agents);
  const rows = sessionGroups({ generatedAt: 10, agents, health: [], localMachine: "studio-mac" }, world).flatMap((g) => g.rows);
  return new Map(rows.map((row) => [row.key, {
    ...row,
    sheet: renderToStaticMarkup(createElement(SessionSheet, { agent: row.agent!, world, machine: "studio-mac", projects: [], flash() {}, onClose() {} })),
  }]));
}

it("shows machine, provider and source independently of task text and status", () => {
  const shown = sessions([
    view({ key: "coord", source: "herdr", kind: "codex", status: "working",
      task: { text: "Coordinate the review", by: "agent", at: 2 } }),
    view({ key: "review", source: "herdr", kind: "agy", status: "working" }),
    view({ key: "blocked", source: "claude-app", kind: "claude", status: "blocked" }),
    view({ key: "queue", source: "codex-app", kind: "codex", queued: 1,
      task: { text: "Handle queue", by: "user", at: 3 } }),
  ]);
  expect(shown.size).toBe(4);
  expect(shown.get("coord")).toMatchObject({ title: "Coordinate the review", state: "work", kind: "Codex", host: "studio-mac" });
  expect(shown.get("coord")!.sheet).toContain("studio-mac · Codex · herdr");
  expect(shown.get("review")).toMatchObject({ state: "work", kind: "Antigravity" });
  expect(shown.get("review")!.sheet).toContain("studio-mac · Antigravity · herdr");
  expect(shown.get("blocked")).toMatchObject({ state: "need", active: "Waiting" });
  expect(shown.get("blocked")!.sheet).toContain("studio-mac · Claude · Desktop");
  expect(shown.get("queue")).toMatchObject({ title: "Handle queue" });
  expect(shown.get("queue")!.sheet).toContain("studio-mac · Codex · Desktop");
});

it("uses a machine-qualified key before the local host and handles older snapshots", () => {
  const remote = view({ key: "machine:remote-mac:claude:42", source: "claude-subagent" });
  expect(activityMetadata(remote, "studio-mac")).toBe("remote-mac · Claude · Subagent");
  expect(activityMetadata(view({ key: "x", source: "agy-app", kind: "agy" }))).toBe("Local machine · Antigravity · Desktop");
  expect(activityMetadata(view({ key: "machine::bad" }), "studio-mac")).toContain("Unknown machine");
});

it("credits a proposal to its recorded agent without inventing an agent for user proposals", () => {
  const idea: IdeaView = {
    id: "one", workstreamId: "ws", parentId: null, name: "One", description: "Check",
    status: "open", pending: "new", latestFinding: null, rationale: null, pendingReason: null,
    proposedBy: "a", proposedAt: 5, hasPlan: false,
  };
  const agents = [view({ key: "a", id: "a", title: "Reviewer" })];
  expect(ideaLine(idea, agents, null, 10)).toBe("Proposed by Reviewer");
  expect(ideaLine({ ...idea, proposedBy: null }, agents, null, 10)).toBe("Proposed");
});
