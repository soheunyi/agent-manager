// The README, docs/ARCHITECTURE.md and the published page describe the same system. These checks catch the ways they
// drift apart without anyone noticing. They do not judge whether the text is right.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_DISPATCH_CAP } from "../server/dispatch/decide.ts";

const root = join(import.meta.dirname, "..");
const read = (file: string): string => readFileSync(join(root, file), "utf8");
const readme = read("README.md");
const summary = read("docs/ARCHITECTURE.md");
const page = read("docs/architecture.html");
const map = read("docs/architecture-map.svg");

const all = (text: string, pattern: RegExp): string[] => [...text.matchAll(pattern)].map((m) => m[1]!);
const flowsOf = (kind: string): string[][] =>
  all(page, new RegExp(`<g class="${kind}[^"]*" data-f="([^"]*)"`, "g")).map((f) => f.split(" ").filter(Boolean));

describe("the architecture docs", () => {
  it("show one shared map with the same description", () => {
    const shown = [
      all(readme, /!\[([^\]]+)\]\(docs\/architecture-map\.svg\)/g),
      all(summary, /!\[([^\]]+)\]\(architecture-map\.svg\)/g),
      all(page, /<img[^>]*src="architecture-map\.svg"[^>]*alt="([^"]+)"/g),
    ];
    for (const alt of shown) expect(alt).toHaveLength(1);
    expect(new Set(shown.flat()).size).toBe(1);
  });

  it("number the steps on the map as the page tells them", () => {
    const story = page.match(/<ol class="ex" id="story">([\s\S]*?)<\/ol>/)?.[1] ?? "";
    const steps = all(map, /<text class="nt"[^>]*>(\d+)<\/text>/g).map(Number).sort((a, b) => a - b);
    expect(steps.length).toBeGreaterThan(0);
    expect(steps).toEqual(all(story, /(<li>)/g).map((_, i) => i + 1));
  });

  it("describe the same commit", () => {
    const [commit] = all(summary, /describe `main` at `([0-9a-f]{7,40})`/g);
    expect(commit).toBeDefined();
    expect(all(page, /Describes <code>main<\/code> at ([0-9a-f]{7,40})/g)).toEqual([commit]);
  });

  it("name only files that exist", () => {
    const code = page.match(/id="codemap">([\s\S]*?)<\/section>/)?.[1] ?? "";
    const listed = all(code, /<span>([^<]+)<\/span>/g).map((f) => (f.endsWith(".py") ? "plugin/skills/agent-manager/" : "server/") + f);
    const table = all(summary, /`((?:server|scripts|docs|plugin|web|test)\/[^`*\s]+)`/g);
    expect(listed.length).toBeGreaterThan(50);
    expect(table.length).toBeGreaterThan(20);
    expect([...listed, ...table].filter((f) => !existsSync(join(root, f)))).toEqual([]);
  });

  it("link only to local files and sections that exist", () => {
    const missing = [
      ...all(summary, /\]\((?!https?:|#)([^)#]+)[^)]*\)/g).map((f) => join("docs", f)),
      ...all(readme, /\]\((?!https?:|#)([^)#]+)[^)]*\)/g),
      ...all(page, /(?:src|href)="(?!https?:|#|')([^"#]+)"/g).map((f) => join(dirname("docs/architecture.html"), f)),
    ].filter((f) => !existsSync(join(root, f)));
    expect(missing).toEqual([]);
    expect(all(page, /href="#([^"]+)"/g).filter((id) => !page.includes(`id="${id}"`))).toEqual([]);
  });

  it("use the current name of the repository and its site", () => {
    const links = all([readme, summary, page].join("\n"), /(?:github\.com\/soheunyi|soheunyi\.github\.io)\/([\w-]+)/g);
    expect(new Set(links)).toEqual(new Set(["project-atlas"]));
  });

  it("give every flow button its steps and at least one arrow", () => {
    const buttons = all(page, /<button type="button" data-f="([^"]+)"/g);
    expect(all(page, /<section class="flow" id="s-([^"]+)"/g).sort()).toEqual([...buttons].sort());
    const arrows = new Set(flowsOf("edge").flat());
    // "task" joins four other flows and "all" lights everything, so neither is a tag in the drawing.
    expect(buttons.filter((b) => b !== "task" && b !== "all" && !arrows.has(b))).toEqual([]);
    expect([...flowsOf("edge"), ...flowsOf("node")].flat().filter((f) => !buttons.includes(f))).toEqual([]);
    const ids = all(page, /<path id="([^"]+)"/g);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("state the worker limit that the server uses", () => {
    expect(page).toContain(`up to ${DEFAULT_DISPATCH_CAP} per project`);
    expect(page).toContain(`At most ${DEFAULT_DISPATCH_CAP} workers per project`);
    expect(summary).toContain(`at most ${DEFAULT_DISPATCH_CAP} workers per project`);
  });
});
