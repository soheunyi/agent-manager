import { expect, it } from "vitest";
import { readLocalReport as parse } from "../server/dispatch/localReport.ts";
const readLocalReport = (id: string, tail: string) => parse("claude", id, tail);
const report = (id: string, result = "tested", status = "OK") => "⏺ AM-RESULT " + id + " " + status + "\n  " + result + "\n  AM-END\n❯";

it("rejects unconfirmed, stale, truncated, echoed, ambiguous or draft-bearing output", () => {
  const r = report("id");
  for (const text of ["", "done", report("other"), r.slice(0, -7), "> " + r, r + "\n" + r, r + " pending draft",
    report("id", "● tool"), report("id", "bad\x00text"), report("id", "x".repeat(32001))]) {
    expect(readLocalReport("id", text)).toBeNull();
  }
  expect(readLocalReport("id", r)).toEqual({ status: "succeeded", result: "tested" });
  expect(readLocalReport("id", r.replace("⏺", "●"))).toBeNull();
  expect(parse("codex", "id", r)).toBeNull();
  expect(parse("agy", "id", r)).toBeNull();
  expect(parse("other", "id", r)).toBeNull();
  expect(parse("claude", "id", r.replace("❯", "›"))).toBeNull();
});

it("recognizes a Claude reply when the instruction remains in history", () => {
  const tail = "❯ End with AM-RESULT id followed by a status\n" + report("id") + "\n? for shortcuts";
  expect(readLocalReport("id", tail)).toEqual({ status: "succeeded", result: "tested" });
});

it("accepts only the current report in a warm pane with an older assignment in history", () => {
  expect(readLocalReport("new", report("old") + "\n> Continue\n" + report("new", "current")))
    .toEqual({ status: "succeeded", result: "current" });
  expect(readLocalReport("old", report("old") + "\n> Continue\n" + report("new"))).toBeNull();
});

it("recognizes standard Codex and Claude footers without swallowing unsent drafts", () => {
  const codex = "• AM-RESULT id OK\ntested\nAM-END\nWorked for 1m 2s\n› Ask Codex to do anything\ngpt-5.4 high · ~/repo";
  const claude = "⏺ AM-RESULT id OK\ntested\nAM-END\n✻ Sautéed for 2m 3s\n5h 80% · 7d 12%\n❯\n? for shortcuts";
  for (const tail of [codex, claude]) {
    const provider = tail === codex ? "codex" : "claude";
    expect(parse(provider, "id", tail)).toEqual({ status: "succeeded", result: "tested" });
    expect(parse(provider, "id", tail + "\n› my draft ? for shortcuts")).toBeNull();
  }
});

// Footer layouts taken from the terminal captures in handoff-summary.test.ts.
const footers = [
  "  Worked for 14s • 4:19 PM\n\n  ↳ Recap: Theorist recommended routing named turns directly and using one\n           moderator otherwise.\n\n› Ask Codex to do anything\n\n  GPT-6.2-Astra high · ~/agent_manager · Advise Agent Manager\n  workstream\n  ← for agents · ? for shortcuts",
  "▸ Worked for 6s • 1:35 AM\n\n› Ask Codex to do anything\n  GPT-6.2-Astra high · ~/single_cell_readings · coordinator\n  ← for agents · ? for shortcuts",
  "✻ Baked for 12s · done 4:19 PM\n\n──────────────────\n❯\n──────────────────\n  7d 48%\n  ⏵⏵ auto mode on (shift+tab to cycle) · ← 1 agent",
];

it.each(footers)("preserves the report and rejects drafts in captured layout %s", footer => {
  const id = "att_" + "1".repeat(32);
  const provider = footer.includes("❯") ? "claude" : "codex";
  const text = (provider === "codex" ? "•" : "⏺") + " AM-RESULT " + id + " FAILED\n  first\n  second\n  AM-END\n" + footer;
  expect(parse(provider, id, text.replaceAll("\n", "\r\n"))).toEqual({ status: "failed", result: "first\nsecond" });
  expect(parse(provider, id, text.replace(/^[>›❯].*$/m, "> my draft ? for shortcuts"))).toBeNull();
  for (const extra of ["❯", "AM-END", "● tool", "review ? for shortcuts", "Worked for 3s", "← for agents · ? for shortcuts do this"]) {
    expect(parse(provider, id, text + "\n" + extra)).toBeNull();
  }
});

it("requires a complete frame and a single visible composer", () => {
  for (const tail of ["", "\n", "\n> continue", "\n›\n❯", "\n›\nnew text", "\n›\nAM-RESULT id OK"])
    expect(parse("codex", "id", "• AM-RESULT id OK\ntext\nAM-END" + tail)).toBeNull();
});

it.each(["high", "xhigh"])("leaves Neon at %s effort to the separate AGY parser", effort => {
  const tail = "  AM-RESULT id OK\n  tested\n  AM-END\n>\n? for shortcuts                  accept-edits · Gemini 4 Neon · " + effort;
  for (const provider of ["agy","claude","codex"]) expect(parse(provider, "id", tail)).toBeNull();
});

it.each(["> End with:", "⏺ Bash(test)", "• Ran an example"])("refuses indented frames inside %s", prefix => {
  for (const bullet of ["●", "•", "⏺"])
    expect(readLocalReport("id", prefix + "\n  " + report("id").replace("⏺", bullet))).toBeNull();
});

it("ignores wrapped echoed instructions but refuses repeated top-level headers", () => {
  const current = report("id");
  for (const prefix of ["> Example AM-RESULT id OK", "  AM-RESULT id FAILED", "❯ End with AM-RESULT id OK"])
    expect(readLocalReport("id", prefix + "\n" + current)?.status).toBe("succeeded");
  expect(readLocalReport("id", "● AM-RESULT id FAILED\n" + current)).toBeNull();
});

it("accepts padded multiword Codex titles with adjacent path recaps only", () => {
  const tail = "• AM-RESULT id OK\ntested\nAM-END\n" + footers[0]!.replace("  workstream\n", "  Manager workstream   \n");
  for (const line of ["~/project", "/tmp/dir", "(notes)", "＇path＇"]) {
    expect(parse("codex", "id", tail.replace("moderator otherwise.", line))?.status).toBe("succeeded");
  }
  for (const separator of ["\n", "──────────────\n", "Worked for 12s\n"])
    expect(parse("codex", "id", tail.replace("           moderator", separator + "           moderator"))).toBeNull();
});
