import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { placeIndex } from "../shared/places.ts";
import { AGY_AUTH_CHECK, AGY_AUTH_UNAVAILABLE } from "../shared/providerAuth.ts";
import type { ProviderUsage } from "../shared/types.ts";
import { Alerts } from "../web/src/Alerts.tsx";
import { Usage } from "../web/src/Usage.tsx";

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
  return {
    alert: renderToStaticMarkup(createElement(Alerts, {
      agents: [], workstreams: [], places: placeIndex([], [], [], []), flash: () => {}, usage,
    })),
    chip: renderToStaticMarkup(createElement(Usage, { usage, now: 0 })),
  };
}

it.each(["", " (source: agy /usage command)"])("reports unavailable Antigravity sign-in with suffix %j", (suffix) => {
  const { alert, chip } = renderAuthState(AGY_AUTH_UNAVAILABLE + suffix);

  expect(alert).toContain(AGY_AUTH_CHECK);
  expect(alert).not.toContain("needs you to sign in again");
  expect(chip).toContain("<span>sign-in unavailable</span>");
  expect(chip).not.toContain("<span>sign in</span>");
});

it("requests sign-in in the alert and chip when Antigravity rejects authentication", () => {
  const { alert, chip } = renderAuthState("agy: usage request rejected authentication (source: agy /usage command)");

  expect(alert).toContain("needs you to sign in again");
  expect(alert).not.toContain(AGY_AUTH_CHECK);
  expect(chip).toContain("<span>sign in</span>");
  expect(chip).not.toContain("<span>sign-in unavailable</span>");
});
