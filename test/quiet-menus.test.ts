// Timeline and Phone access are one step further from the rail.
// scripts/verify-quiet-menus-browser.mjs goes through the same in a browser.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Rail, type Section } from "../web/src/overview/Sidebar.tsx";

describe("the rail", () => {
  const rail = (section: Section) => renderToStaticMarkup(createElement(Rail, { section, onSection: () => {}, home: { label: "Go to Main", onGo: () => {} }, alert: null, waiting: 0 }));
  const buttons = (html: string) => [...html.matchAll(/<button[^>]*class="ov-rail-btn[^>]*>/g)].map(([tag]) => `${/aria-label="([^"]*)"/.exec(tag)![1]!.replace("&amp;", "&")}${/aria-current/.test(tag) ? "*" : ""}`);

  it("names the pages that are used often, and Settings", () => {
    expect(buttons(rail("workstreams"))).toEqual(["Projects*", "All sessions", "Settings"]);
    expect(buttons(rail("phone"))).toEqual(["Projects", "All sessions", "Settings*"]);
  });

  it("marks All sessions while its Timeline is open", () => {
    expect(buttons(rail("timeline"))).toEqual(["Projects", "All sessions*", "Settings"]);
  });
});
