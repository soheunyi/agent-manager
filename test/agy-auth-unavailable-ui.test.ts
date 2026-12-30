import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { placeIndex } from "../shared/places.ts";
import { AGY_AUTH_CHECK, AGY_AUTH_UNAVAILABLE } from "../shared/providerAuth.ts";
import type { ProviderUsage, Snapshot } from "../shared/types.ts";
import { OverviewShell } from "../web/src/overview/OverviewShell.tsx";

function renderAuthState(authError: string) {
  const usage: ProviderUsage[] = [{
    provider: "agy",
    plan: null,
    windows: [],
    updatedAt: null,
    stale: false,
    headroom: null,
    note: null,
    authError,
  }];
  const snapshot: Snapshot = { generatedAt: 0, agents: [], ideas: [], health: [], usage, workstreams: [{ id: "ws", name: "Project", mainId: null, threadIds: [] }] };
  const page = (section: "workstreams" | "sessions") => renderToStaticMarkup(createElement(OverviewShell, {
    snapshot, places: placeIndex([], snapshot.workstreams!, []), now: 0, lost: false, section,
    onSection: () => {}, flash: () => {}, renderOpen: () => null, children: null,
  }));
  return {
    alert: page("workstreams").match(/<section class="ov-dock".*?<\/section>/s)?.[0],
    limits: page("sessions").match(/<section class="ov-usage".*?<\/section>/s)?.[0],
  };
}

it.each(["", " (source: agy /usage command)"])("reports unavailable Antigravity sign-in with suffix %j", (suffix) => {
  const { alert, limits } = renderAuthState(AGY_AUTH_UNAVAILABLE + suffix);

  expect(alert).toContain(AGY_AUTH_CHECK);
  expect(alert).not.toContain("needs you to sign in again");
  expect(limits).toContain(AGY_AUTH_CHECK);
  expect(limits).not.toContain("needs you to sign in again");
});

it("requests sign-in beside Main and in the limits when Antigravity rejects authentication", () => {
  const { alert, limits } = renderAuthState("agy: usage request rejected authentication (source: agy /usage command)");

  expect(alert).toContain("needs you to sign in again");
  expect(alert).not.toContain(AGY_AUTH_CHECK);
  expect(limits).toContain("needs you to sign in again");
  expect(limits).not.toContain(AGY_AUTH_CHECK);
});
