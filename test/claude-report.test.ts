import { expect, it } from "vitest";
import { readClaudeReport } from "../server/dispatch/claudeReport.ts";
const id = "att_" + "b".repeat(32);
const frame = "⏺ AM-RESULT " + id + " OK\n  Working tree has 2 modified files.\n  AM-END";
const read = (tail: string) => readClaudeReport("claude", id, tail);

it("accepts prior turns and an echoed instruction only before the final Claude reply", () => {
  const prior = frame.replace(id, "att_" + "a".repeat(32)).replace("Working", "Old");
  const reply = frame + "\n❯";
  expect(read(prior + "\n❯ Return AM-RESULT " + id + " OK\n" + reply))
    .toEqual({ status: "succeeded", result: "Working tree has 2 modified files." });
  expect(read(prior + "\n❯")).toBeNull();
  expect(read(frame + "\n" + prior + "\n❯")).toBeNull();
  expect(read(reply + "\n  ⏵⏵ auto mode on · 1 shell · esc to interrupt")).toBeNull();
  expect(read(frame)).toBeNull();
});

// Preserve the collapsed and expanded Claude terminal captures from
// handoff-summary.test.ts. Only the final reply uses synthetic framing.
const collapsed = "❯ Post your second-round answer to the board via HTTP.\n  Include only your final answer text.\n\n  Ran 1 shell command\n\n" +
  frame + "\n\n✻ Baked for 12s · done 4:19 PM\n\n──────────────────────────────────────────────────────────────────────────\n❯\n──────────────────────────────────────────────────────────────────────────\n  7d 48%\n  ⏵⏵ auto mode on (shift+tab to cycle) · ← 1 agent\n";
const expanded = "❯ Check git status and report.\n\n⏺ Bash(git status --short)\n  ⎿  M server/dispatch.ts\n     M server/health.ts\n\n" +
  frame + "\n\n✻ Crunched for 4s · done 2:10 PM\n\n❯\n  5h 12% · 7d 48%\n  ⏵⏵ bypass permissions on (shift+tab to cycle)\n";

it.each([collapsed, expanded, frame + "\n✻ Sautéed for 2m 3s\n5h 80% · 7d 12%\n❯\n? for shortcuts", frame + "\n❯"])(
  "parses complete Claude reports only with the matching assignment", tail => {
    expect(read(tail)).toEqual({ status: "succeeded", result: "Working tree has 2 modified files." });
    expect(read(tail.replaceAll("\n", "   \r\n").replace(" OK", " FAILED"))?.status).toBe("failed");
    for (const p of ["agy", "codex", ""]) expect(readClaudeReport(p, id, tail)).toBeNull();
    expect(read(tail.replace("\n❯", "\n❯ draft ? for shortcuts"))).toBeNull();
  });

it.each(["Worked for 5s", "▸ Worked for 6s • 1:35 AM", "↳ Recap: hello\n          leaked", "← for agents",
  "GPT-6.2-Astra high · ~/agent_manager · Advise Agent Manager", "? for shortcuts  accept-edits · Gemini 4 Neon · high",
  "● Read(example) (ctrl+o to expand)", "› Ask Codex to do anything", "❯ draft", "❯", ">", "AM-END"])(
  "rejects stray content on either side of the composer %s", extra => {
    expect(read(frame + "\n" + extra + "\n❯")).toBeNull();
    expect(read(frame + "\n❯\n" + extra)).toBeNull();
  });

it("rejects misplaced or disordered Claude status lines, echoes, duplicates, stale IDs and tool output", () => {
  for (const extra of ["? for shortcuts", "⏵⏵ auto mode on", "5h 12%\n✻ Crunched for 4s"])
    expect(read(frame + "\n" + extra + "\n❯")).toBeNull();
  for (const extra of ["✻ Crunched for 4s", "7d 12%\n7d 12%", "? for shortcuts\n5h 12%"])
    expect(read(frame + "\n❯\n" + extra)).toBeNull();
  for (const text of ["  " + frame, "❯ " + frame, frame.replace("⏺","•"), frame.replace(id, id + "2"),
    frame + "\n" + frame, frame.replace("Working", "⎿ Working"), frame.replace("AM-END","")])
    expect(read(text + "\n❯")).toBeNull();
});
