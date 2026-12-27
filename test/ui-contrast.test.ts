import fs from "node:fs";
import { describe, expect, it } from "vitest";

// Text colours must stay readable (WCAG AA, 4.5:1) on every surface they are used on, in light and dark mode.
const css = fs.readFileSync(new URL("../web/src/styles.css", import.meta.url), "utf8");
const [light, dark] = [...css.matchAll(/:root \{([^}]*)\}/g)].map((m) =>
  Object.fromEntries([...m[1]!.matchAll(/--([\w-]+): (#[0-9a-f]{6});/g)].map((t) => [t[1]!, t[2]!])),
) as [Record<string, string>, Record<string, string>];

const luminance = (hex: string): number => {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a: string, b: string): number => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
};

const surfaces = ["bg", "panel", "rail-bg", "hover"];
const pairs: [string, string][] = [
  ...["text", "muted", "faint", "working", "blocked", "done", "bad", "active", "role-ui"].flatMap((ink) =>
    surfaces.map((s): [string, string] => [ink, s])),
  ["text", "select"], ["muted", "select"], ["accent-ink", "accent"], ["panel", "text"],
  ["urgent-ink", "urgent-bg"], ["warn-ink", "warn-bg"], ["info-ink", "info-bg"], ["good-ink", "good-bg"], ["map-pending-fg", "map-pending-bg"],
  // Unread and paused exchanges: tinted cards with plain pills on them.
  ["info-ink", "panel"], ["warn-ink", "panel"], ["muted", "info-bg"], ["muted", "warn-bg"], ["text", "info-bg"], ["text", "warn-bg"],
];

describe.each([["light", light], ["dark", { ...light, ...dark }]] as const)("%s palette", (_name, palette) => {
  it("keeps text readable on every surface", () => {
    const low = pairs.map(([ink, surface]) => ({ ink, surface, ratio: Number(contrast(palette[ink]!, palette[surface]!).toFixed(2)) }))
      .filter((p) => !(p.ratio >= 4.5));
    expect(low).toEqual([]);
  });
});
