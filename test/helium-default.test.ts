import { expect, it } from "vitest";
import { DEFAULT_AGY_MODEL, workerLaunchArgs } from "../server/dispatch.ts";
import { readAgyReport } from "../server/dispatch/agyReport.ts";
import { loadRoleDefaults } from "../server/roleDefaults.ts";

it("keeps the AGY light default and fallback on Helium High and heavy on Neon High", () => {
  const { light, heavy } = loadRoleDefaults().executor;
  expect(light.agy?.model).toBe("gemini-helium-high");
  expect(DEFAULT_AGY_MODEL).toBe(light.agy?.model);
  expect(workerLaunchArgs("agy", DEFAULT_AGY_MODEL)).toEqual(["--model", "gemini-helium-high", "--mode", "accept-edits"]);
  expect(heavy.agy?.model).toBe("gemini-4-neon-high");
});

const id = "att_" + "a".repeat(32);
const screen = (model: string) => `> Return a short result
20 in | 10 out
  AM-RESULT ${id} OK
  complete
  AM-END
────────────────────
>
────────────────────
? for shortcuts                  accept-edits · ${model} · high`;

it.each(["Gemini Helium", "Gemini Neon", "Gemini Hydrogen", "Gemini 4 Neon", "Gemini 4 Hydrogen"])(
  "recognizes a complete %s result and rejects concatenated screens", model => {
    const tail = screen(model);
    expect(readAgyReport("agy", id, tail)).toEqual({ status: "succeeded", result: "complete" });
    expect(readAgyReport("agy", id, tail + "\n" + tail)).toBeNull();
  },
);

it("still rejects unknown model labels", () => {
  expect(readAgyReport("agy", id, screen("Gemini Helium Preview"))).toBeNull();
});
