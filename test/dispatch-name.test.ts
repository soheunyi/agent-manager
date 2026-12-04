// herdr refuses agent names that are not lowercase (1-32 characters of a-z, 0-9, '-', '_', starting with a letter).
// The first live dispatch failed because the pane slug kept the capital in "w8:pK".

import { describe, expect, it } from "vitest";
import { workerNameForLabel } from "../server/dispatch.ts";

const HERDR_NAME = /^[a-z][a-z0-9_-]{0,31}$/;

describe("workerNameForLabel", () => {
  it("gives a herdr-valid name for a pane ID with capitals", () => {
    const name = workerNameForLabel("identity-link-fix", "w8:pK");
    expect(name).toBe("wrk-identity-link-fix-w8pk");
    expect(name).toMatch(HERDR_NAME);
  });

  it("stays within 32 characters for long labels and pane IDs", () => {
    for (const [label, pane] of [
      ["A Very Long Label For Review Work!!", "w12:pAB3"],
      ["", "W99:PZZZZZZ"],
      ["Ünïcode label", "w1:p1"],
    ] as const) {
      expect(workerNameForLabel(label, pane)).toMatch(HERDR_NAME);
    }
  });
});
