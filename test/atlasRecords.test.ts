// The list of records: levels, counts, and what an older record without a label shows. Invented records only.
import { createElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { AtlasRecord } from "../shared/projectAtlas.ts";
import { atLevel, countLevels } from "../web/src/research/notes.ts";
import { RecordList, RecordTable } from "../web/src/research/Records.tsx";

const NOW = new Date(2026, 11, 28, 12).getTime();
const record = (title: string, significance: AtlasRecord["significance"], more: Partial<AtlasRecord> = {}): AtlasRecord =>
  ({ name: `2026-12-01_${title}.md`, title, date: "2026-12-01", significance, superseded: false, related: [], body: "", ...more });
const all = [record("a", "major"), record("b", "standard"), record("c", "minor"), record("d", ""), record("e", "major", { superseded: true })];
const list = (more: Partial<Parameters<typeof RecordList>[0]> = {}) =>
  renderToStaticMarkup(createElement(RecordList, { all, found: all, level: null, onLevel: () => {}, now: NOW, onOpen: () => {}, ...more }));
const rows = (html: string) => [...html.matchAll(/<tr[^>]*><td>(.*?)<\/td><td>(.*?)<\/td><td>(.*?)<\/td><\/tr>/g)].map((m) => m.slice(1).map((c) => c!.replace(/<[^>]+>/g, "")));
const counts = (html: string) => [...html.matchAll(/(Major|Standard|Minor) <small>(\d+)<\/small>/g)].map((m) => `${m[1]} ${m[2]}`);

describe("the significance of a record", () => {
  it("counts a record without a label as standard", () => {
    expect(atLevel(record("d", ""))).toBe("standard");
    expect(countLevels(all)).toEqual({ major: 2, standard: 2, minor: 1 });
  });

  it("has a column of its own beside the date, and says so when there is no label", () => {
    expect(rows(list())).toEqual([
      ["a", "Major", "1 December"], ["b", "Standard", "1 December"], ["c", "Minor", "1 December"], ["d", "Not set", "1 December"], ["e Superseded", "Major", "1 December"],
    ]);
    expect(list()).toContain('<th scope="col">Significance</th>');
  });

  it("shows one level, and counts every level before that", () => {
    const html = list({ level: "standard" });
    expect(rows(html).map((r) => r[0])).toEqual(["b", "d"]);
    expect(counts(html)).toEqual(["Major 2", "Standard 2", "Minor 1"]);
    expect(html).toMatch(/aria-pressed="true"[^>]*><span><svg[^>]*is-standard/);
  });

  it("counts only what the search leaves", () => {
    const html = list({ found: all.slice(0, 2), level: "minor" });
    expect(counts(html)).toEqual(["Major 1", "Standard 1", "Minor 0"]);
    expect(html).toContain("No record matches.");
  });

  it("says where older records are when none has a label", () => {
    const old = [record("x", ""), record("y", "")];
    expect(list({ all: old, found: old, level: "major" })).toContain("Find them under All or Standard.");
    expect(rows(list({ all: old, found: old, level: "standard" }))).toHaveLength(2);
  });

  it("sends nobody to another level when the search finds nothing", () => {
    const old = [record("x", ""), record("y", "")];
    for (const level of ["major", "standard", "minor"] as const) {
      const html = list({ all: old, found: [], level });
      expect(html).toContain("No record matches.");
      expect(html).not.toContain("Find them under");
    }
  });

  it("needs no filter for one record, but keeps one that is on", () => {
    expect(list({ all: [all[0]!], found: [all[0]!] })).not.toContain("rs-levels");
    expect(list({ all: [all[0]!], found: [all[0]!], level: "minor" })).toContain("rs-levels");
  });

  it("opens a record once, from anywhere in its row", () => {
    const onOpen = vi.fn();
    const table = RecordTable({ records: all, now: NOW, onOpen }) as ReactElement<{ children: ReactElement<{ children: ReactNode }>[] }>;
    const row = (table.props.children[1]!.props.children as ReactElement<{ onClick: () => void; children: ReactElement<{ children: ReactElement<{ onClick?: () => void }> }>[] }>[])[1]!;
    expect(row.props.children[0]!.props.children.props.onClick).toBeUndefined();
    row.props.onClick();
    expect(onOpen.mock.calls).toEqual([[all[1]]]);
  });
});
