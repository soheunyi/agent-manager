// With a mounted home hub the pages show the hub's projects. A stopped worker of this computer must still be seen there.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { placeIndex } from "../shared/places.ts";
import type { AgentView, Snapshot } from "../shared/types.ts";
import { buildOverviewDataset } from "../web/src/fixtures/overviewFixtures.ts";
import { localNeeds, type World } from "../web/src/overview/model.ts";
import { OverviewShell } from "../web/src/overview/OverviewShell.tsx";
import type { Section } from "../web/src/overview/Sidebar.tsx";
import { view } from "./helpers.ts";

const NOW = new Date(2026, 5, 10, 14, 0).getTime();
const HUB = { hubMailWorkstreams: [{ id: "on-hub", name: "Hub project" }] };

const pane = (id: string, change: Partial<AgentView> = {}): AgentView => view({
  id, key: `herdr:${id}`, source: "herdr", status: "blocked", title: id,
  herdr: { paneId: `w9:${id}`, workspaceId: "w9", tabId: "w9:t1", name: id, focused: false, agentSession: id },
  ...change,
});

function snapshotWith(extra: AgentView[]) {
  const { snapshot } = buildOverviewDataset(NOW);
  return { ...snapshot, agents: [...snapshot.agents.filter((a) => a.status !== "blocked"), ...extra] };
}
function worldWith(extra: AgentView[]): World {
  const s = snapshotWith(extra);
  const base = { agents: s.agents, workstreams: s.workstreams ?? [], ideas: s.ideas ?? [], held: [], now: NOW };
  return { ...base, places: placeIndex(base.agents, base.workstreams, base.ideas) };
}
function page(extra: AgentView[], section: Section, change: object = HUB): string {
  const next = { ...snapshotWith(extra), peerHeldExchanges: [], ...change };
  return renderToStaticMarkup(createElement(OverviewShell, {
    snapshot: next, places: placeIndex(next.agents, next.workstreams ?? [], next.ideas ?? []), now: NOW, lost: false, section,
    onSection: () => {}, flash: () => {}, renderOpen: () => null, children: null,
  }));
}
const waiting = (html: string): number => Number(/(\d+) waiting for you\./.exec(html)?.[1] ?? 0);

const placed = pane("placed", { ideaId: "i-labels" });
const stray = pane("stray", { dispatch: { by: "server", at: 1, task: "Lost work" } });

describe("stopped workers of this computer, with a mounted hub", () => {
  it("finds the workers of local projects and those of none, once each", () => {
    expect(localNeeds(worldWith([placed, stray])).map((n) => [n.id, n.kind === "agent" ? n.project ?? null : null])).toEqual([
      ["agent:herdr:placed", "Bird-call detection in noisy field recordings"],
      ["agent:herdr:stray", null],
    ]);
  });

  it("leaves out a worker that runs, one that ended and a pane that nobody gave work", () => {
    const quiet = [pane("runs", { ideaId: "i-labels", status: "working" }), pane("own")];
    const ended = pane("ended", { ideaId: "i-labels", stopped: { paneId: "w9:ended" } as AgentView["stopped"] });
    expect(localNeeds(worldWith([...quiet, ended]))).toEqual([]);
  });

  it("shows them on the page of a hub project, with their project and a way to the pane", () => {
    const html = page([placed, stray], "workstreams");
    expect(html).toContain("Hub project");
    expect(html).toContain("Needs you");
    expect(html).toContain("Bird-call detection in noisy field recordings");
    expect(html).toContain("Lost work");
    expect(html).toContain("Go to pane");
    expect(html).not.toContain("Chat stopped for permission");
  });

  it("shows them also on a hub that has no project yet", () => {
    const html = page([placed, stray], "workstreams", { hubMailWorkstreams: [] });
    expect(html).toContain("Start a project");
    expect(html).toContain("Lost work");
    expect(html).toContain("Go to pane");
    expect(page([], "workstreams", { hubMailWorkstreams: [], usage: [] })).not.toContain("ov-dock");
  });

  it("asks for a new sign-in also where there is no project yet", () => {
    const usage = [{ provider: "claude", authError: "expired" }] as unknown as Snapshot["usage"];
    for (const change of [{ hubMailWorkstreams: [] }, { workstreams: [], ideas: [] }]) {
      const html = page([], "workstreams", { ...change, usage });
      expect(html).toContain("Start a project");
      expect(html).toContain("Claude needs you to sign in again");
    }
  });

  it("counts them on every other page", () => {
    for (const section of ["sessions", "timeline", "search", "phone"] as const) {
      expect(waiting(page([placed, stray], section))).toBe(2);
    }
  });

  it("counts a worker of no project also without a hub", () => {
    expect(waiting(page([stray], "sessions", {})) - waiting(page([], "sessions", {}))).toBe(1);
  });
});
