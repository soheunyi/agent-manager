import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { placeIndex } from "../shared/places.ts";
import type { AgentView, IdeaView } from "../shared/types.ts";
import { AtlasActivityRail } from "../web/src/AtlasShell.tsx";
import { activityMetadata } from "../web/src/format.ts";
import { view } from "./helpers.ts";

function render(agents: AgentView[], ideas: IdeaView[] = []) {
  return renderToStaticMarkup(createElement(AtlasActivityRail, {
    agents, ideas, workstreams: [], places: placeIndex(agents, [], ideas),
    localMachine: "studio-mac", now: 10, draft: "",
    onDraftChange() {}, onInspectIdea() {}, onFocusSessions() {},
  }));
}

it("shows machine, provider and source independently of task text and status", () => {
  const html = render([
    view({ key: "coord", source: "herdr", kind: "codex", status: "working",
      task: { text: "Coordinate the review", by: "agent", at: 2 } }),
    view({ key: "review", source: "herdr", kind: "agy", status: "working" }),
    view({ key: "blocked", source: "claude-app", kind: "claude", status: "blocked" }),
    view({ key: "queue", source: "codex-app", kind: "codex", queued: 1,
      task: { text: "Handle queue", by: "user", at: 3 } }),
  ]);
  expect(html.match(/class="atlas-feed-origin"/g)).toHaveLength(4);
  expect(html).toContain("studio-mac · Codex · herdr</div><p class=\"atlas-feed-body\">Coordinate the review");
  expect(html).toContain("studio-mac · Antigravity · herdr</div><div class=\"atlas-feed-actions\">");
  expect(html).toContain("studio-mac · Claude · Desktop");
  expect(html).toContain("Waiting for approval");
  expect(html).toContain("studio-mac · Codex · Desktop");
  expect(html).toContain("Handle queue");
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
  const html = render([view({ key: "a", id: "a" })], [idea, { ...idea, id: "two", proposedBy: null }]);
  expect(html.match(/Proposed by studio-mac · Claude · Desktop/g)).toHaveLength(1);
  expect(html.match(/class="atlas-feed-origin"/g)).toHaveLength(1);
});
