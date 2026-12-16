import { it, expect } from "vitest";
import { readCodexReport } from "../server/dispatch/codexReport.ts";

const id = "att_" + "a".repeat(32);
const read = (tail: string) => readCodexReport("codex", id, tail);
const frame = "• AM-RESULT " + id + " OK\n  Done, tests pass.\n  AM-END";
const composer = "› Ask Codex to do anything";
const hints = "  ← for agents · ? for shortcuts";
// Layouts captured in cleanTail and handoff-summary. Substitute a framed
// result for the final answer, retaining the surrounding terminal layout.
const simple = frame + "\n\n  Worked for 7s • 10:51 PM\n\n\n" + composer + "\n\n" + hints + "\n";
const history = "› Post your two-sentence assessment to the board and include no logs.\n  Follow the board format carefully.\n\n• I'll post the two-sentence assessment to the board.\n\n• Ran AM=\"http://localhost:7777\" …\n  └    }\n    + 1 line (⌃t to expand)\n";
const wrapped = history + "\n" + frame + "\n\n  Worked for 14s • 4:19 PM\n\n  ↳ Recap: Theorist recommended routing named turns directly and using one\n           moderator otherwise.\n\n" +
  composer + "\n\n  GPT-6.2-Astra high · ~/agent_manager · Advise Agent Manager\n  workstream\n" + hints;
const pre = "› Reread coordinator.md and reply in one line to confirm.\n\n▸ Worked for 6s • 1:35 AM\n\n" + frame +
  "\n\n  ↳ Recap: Both CPU audits are complete.\n\n" + composer + "\n\n  GPT-6.2-Astra high · ~/single_cell_readings · coordinator\n" + hints;

it.each([simple, wrapped, pre, frame + "\n›", frame + "\nWorked for 1m 2s\n›\ngpt-5.4 high · ~/repo"])(
  "accepts a complete Codex report and refuses other provider assignments", tail => {
    expect(read(tail)).toEqual({ status: "succeeded", result: "Done, tests pass." });
    expect(read(tail.replace(" OK", " FAILED").replaceAll("\n", "  \r\n"))?.status).toBe("failed");
    for (const provider of ["agy","claude",""]) expect(readCodexReport(provider, id, tail)).toBeNull();
  });

it.each(["› continue", "› my draft ? for shortcuts", "› Ask Codex to do anything else", "›\n  second line",
  "❯", ">", "›\n›", "›\n  └ output", "›\n5h 80% · 7d 12%", "›\n⏵⏵ auto mode on (shift+tab to cycle)"])(
  "rejects a populated or ambiguous composer %s", text => {
    expect(read(simple.replace(composer, text))).toBeNull();
    expect(read(frame + "\n" + text)).toBeNull();
  });

it("refuses misplaced, repeated and cross-provider footer content", () => {
  for (const extra of ["✻ Baked for 12s · done 4:19 PM", "* Waited for 5s", "7d 48%", "⏵⏵ auto mode on",
    "? for shortcuts", hints, "review ? for shortcuts", "accept-edits · Gemini 4 Neon · high",
    "gpt-5.4 high · ~/repo", "Worked for 5s\nWorked for 2s", "  ↳ Recap: text\n\n           other"])
    expect(read(frame + "\n" + extra + "\n›")).toBeNull();
  expect(read(wrapped.replace("  workstream", "  Manager workstream   "))?.result).toBe("Done, tests pass.");
  expect(read(wrapped.replace("moderator otherwise.", "~/project"))?.status).toBe("succeeded");
  expect(read(wrapped.replace("  workstream", "  ❯ draft"))).toBeNull();
  expect(read(wrapped + "\n" + hints)).toBeNull();
});

it("rejects echo, tool, duplicate, truncated and malformed frames while allowing stale history", () => {
  const old = simple.replace(id, "att_" + "b".repeat(32));
  expect(read(old + "\n› Follow up\n" + simple)?.status).toBe("succeeded");
  expect(read("› End with AM-RESULT " + id + " OK\n" + simple)?.status).toBe("succeeded");
  for (const tail of [old, simple + old, simple + simple, "  " + simple, "> echo\n  " + simple,
    "• Ran tool\n  " + simple, simple.replace("•", "⏺"), simple.replace("AM-END", ""),
    frame, frame + "\n›\nAM-END", simple.replace("Done", "● tool"), simple.replace("Done", "\x00"),
    simple.replace("Done", "a".repeat(32001)), simple.replace("Done, tests pass.", "")]) expect(read(tail)).toBeNull();
});

it("requires an adjacent wrapped title and refuses status and control lines in that slot", () => {
  for (const gap of ["\n", "\n  \n"]) {
    expect(read(wrapped.replace("  workstream", gap + "  workstream"))).toBeNull();
  }
  for (const status of ["1 background terminal running", "1 background process running", "2 background processes running",
    "Worked for 7s", "AM-END", "7d 10%", "1 shell", "› filled", "5h", "AM-RESULT another OK"]) {
    expect(read(wrapped.replace("  workstream", "  " + status))).toBeNull();
    expect(read(wrapped.replace("  workstream", "\n  " + status))).toBeNull();
  }
  expect(read(wrapped.replace("  workstream", "  workstream\n"))).toBeNull();
});

it("rejects duplicate end delimiters regardless of footer location", () => {
  for (const place of ["Worked for 14s", "↳ Recap:", "moderator otherwise.", "Advise Agent Manager", "workstream", "← for agents"])
    expect(read(wrapped.replace(place, "AM-END"))).toBeNull();
});

it("rejects reversed ordering within each footer section", () => {
  expect(read(frame + "\n  ↳ Recap: done\n  Worked for 7s\n›")).toBeNull();
  expect(read(frame + "\n  ↳ Recap: done\n           Worked for 7s\n›")).toBeNull();
  expect(read(frame + "\n›\n" + hints + "\n  GPT-6.2-Astra high · ~/repo")).toBeNull();
});
