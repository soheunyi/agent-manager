// The notes of the map, their lines and the ways behind them can be read in light and dark mode. Colours only, no page.
import fs from "node:fs";
import { describe, expect, it } from "vitest";

const read = (path: string): string => fs.readFileSync(new URL(`../web/src/${path}`, import.meta.url), "utf8");
const css = read("research/research.css");
const tokens = (text: string, name: string): string[] => [...text.matchAll(new RegExp(`--${name}: (#[0-9a-f]{6});`, "g"))].map((m) => m[1]!);
/** The light value comes first in both files, and the dark one second. */
const value = (name: string, mode: 0 | 1): string => tokens(name.startsWith("rs-") ? css : read("overview/overview.css"), name)[mode]!;

type Rgb = [number, number, number];
const rgb = (hex: string): Rgb => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as Rgb;
const luminance = (c: Rgb): number => {
  const [r, g, b] = c.map((v) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4)) as Rgb;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a: Rgb, b: Rgb): number => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
};

describe.each([["light", 0], ["dark", 1]] as const)("the notes in %s mode", (_name, mode) => {
  const share = Number(/var\(--note\) (\d+)%, var\(--ov-card\)/.exec(css)![1]) / 100;
  const card = rgb(value("ov-card", mode));
  const cards = [card, ...tokens(css, "note").map((note) => rgb(note).map((v, i) => v * share + card[i]! * (1 - share)) as Rgb)];

  it("keep their words readable on every colour of note", () => {
    expect(cards).toHaveLength(6);
    for (const ink of ["ov-ink", "ov-ink-2", "ov-select-ink", "rs-source"]) {
      for (const on of cards) expect(contrast(rgb(value(ink, mode)), on), `${ink} on ${on.map(Math.round)}`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("have lines that stand out from the ground", () => {
    expect(contrast(rgb(value("rs-line", mode)), rgb(value("ov-ground", mode)))).toBeGreaterThanOrEqual(3);
  });
});
