// The logo leads to Main, from Main back to the last agent, and else to the message box. Its name says which.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { homeLabel, homeStep } from "../web/src/overview/home.ts";
import { Rail } from "../web/src/overview/Sidebar.tsx";

const agents = [{ id: "a", name: "Field tests" }, { id: "b", name: "Label audit" }];

describe("where the logo leads", () => {
  it("goes to Main while Main is not on screen, whatever was open last", () => {
    expect(homeStep(false, "a", agents)).toEqual({ to: "main" });
    expect(homeStep(false, null, [])).toEqual({ to: "main" });
  });

  it("goes back from Main to the last agent of this project", () => {
    expect(homeStep(true, "b", agents)).toEqual({ to: "agent", id: "b", name: "Label audit" });
  });

  it("stays in Main when there is no last agent, or it was deleted", () => {
    expect(homeStep(true, null, agents)).toEqual({ to: "write" });
    expect(homeStep(true, "gone", agents)).toEqual({ to: "write" });
    expect(homeStep(true, "a", [])).toEqual({ to: "write" });
  });

  it("is a button that names where it leads", () => {
    const label = homeLabel(homeStep(true, "b", agents));
    expect(label).toBe("Back to Label audit");
    const html = renderToStaticMarkup(createElement(Rail, { section: "workstreams", onSection: () => {}, home: { label, onGo: () => {} }, alert: null, waiting: 0 }));
    expect(html).toContain('<button type="button" class="ov-brand" aria-label="Project Atlas. Back to Label audit" title="Project Atlas. Back to Label audit">');
  });
});
