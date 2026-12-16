import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { readAgyReport } from "../server/dispatch/agyReport.ts";

// Captured layout from cleanTail.test.ts (w8:p4). Only the requested
// response frame is synthetic. Keep prompt, tool and footer boundaries.
const id = "att_" + "1".repeat(32);
const read = (s: string) => readAgyReport("agy", id, s);
const prompt = "> In /Users/soheunyi/agent_manager, append exactly one line\n\n  Finish with a short summary of what you changed and what is not done.";
const tool = "● Read(~/agent_manager/scratch/notice-test.txt) (ctrl+o to expand)";
const tokens = "4.7k in | 1.5k out | 1.1k thinking";
const body = "  → Changed: Created scratch/notice-test.txt.\n\n\n  → Not done: Nothing remains for this task.";
const frame = "  AM-RESULT " + id + " OK\n" + body + "\n  AM-END";
const footer = `
────────────────────────────────────────────────────────────────────────
>
────────────────────────────────────────────────────────────────────────
? for shortcuts                  accept-edits · Gemini 4 Hydrogen · high
`;
const tail = [prompt, tool, frame, footer].join("\n\n");

it("accepts unbulleted replies after a captured collapsed tool or token boundary", () => {
  for (const boundary of [tool, tokens, tokens + "\n" + tool]) {
    const screen = tail.replace(tool, boundary);
    expect(read(screen)).toEqual({ status: "succeeded", result:
      "→ Changed: Created scratch/notice-test.txt.\n\n\n→ Not done: Nothing remains for this task." });
    expect(read(screen.replaceAll("\n", "  \r\n").replace(" OK", " FAILED"))?.status).toBe("failed");
  }
});

it.each(["high", "xhigh"])("supports the configured Neon variant at %s effort", effort => {
  expect(read(tail.replace("Hydrogen · high", "Neon · " + effort))?.status).toBe("succeeded");
});

it("uses the unmodified captured review pane footer without trusting a clipped frame", () => {
  const raw = readFileSync(new URL("fixtures/auth-review-pane.txt", import.meta.url), "utf8");
  expect(read(raw)).toBeNull();
  const divider = raw.indexOf("────────");
  expect(divider).toBeGreaterThan(0);
  const framed = "  AM-RESULT " + id + " OK\n" + raw.slice(0, divider) + "  AM-END\n" + raw.slice(divider);
  expect(read(framed)).toBeNull();
  expect(read(prompt + "\n" + tokens + "\n" + framed)?.result).toContain("401 colon/dash");
});

it("rejects echoed instructions, fabricated bullets, unverified providers and expanded tool text", () => {
  for (const provider of ["claude", "codex", "other"]) expect(readAgyReport(provider, id, tail)).toBeNull();
  for (const boundary of ["> Use this example", "● Bash(test)", "  " + tool, "  " + tokens,
    tool + "\n  └ shell output", "⏺ Bash(test)", "• Ran test", ""]) {
    expect(read(tail.replace(tool, boundary))).toBeNull();
  }
  for (const header of ["● AM-RESULT", "  ● AM-RESULT", "AM-RESULT", "   AM-RESULT"])
    expect(read(tail.replace("  AM-RESULT", header))).toBeNull();
});

it("never accepts stale, repeated, partial or ambiguous frames and drafts", () => {
  for (const text of [tail.replace(id, "att_" + "2".repeat(32)), tail + tail, tail.replace("AM-END", "AM-"),
    tail.replace("\n>\n", "\n> a draft ? for shortcuts\n"), tail + "new text", tail.replace(footer, ""),
    tail.replace(body, ""), tail.replace(body, "  \x00bad"), tail.replace(body, "  " + "x".repeat(32001)),
    tail.replace(body, "  body\n> another request"), tail.replace(body, "  body\n  └ tool")])
    expect(read(text)).toBeNull();
});

it("requires a blank line between a collapsed tool and the response", () => {
  expect(read(tail.replace(tool + "\n\n", tool + "\n"))).toBeNull();
  expect(read(tail.replace(tool + "\n\n", tokens + "\n"))?.status).toBe("succeeded");
});

it("limits framing checks to replies after a verified boundary, never the echoed template", () => {
  for (const example of [frame, frame.replace(" OK", " <OK|FAILED>")]) {
    const echo = prompt + "\n\n" + example;
    for (const boundary of [tool, tokens]) {
      expect(read(echo + "\n\n" + boundary + "\n\n" + frame + footer)?.status).toBe("succeeded");
      expect(read(echo + "\n\n" + boundary + "\n\n" + frame + "\n\n" + frame + footer)).toBeNull();
      expect(read(echo + "\n\n" + boundary + "\n\n" + frame + "\n" + tokens + "\n" + frame + footer)).toBeNull();
      expect(read(boundary + "\n" + echo + footer)).toBeNull();
    }
    expect(read(echo + footer)).toBeNull();
  }
});

it("rejects embedded result and end markers within a single frame", () => {
  for (const line of ["  AM-END", "  AM-END extra", "  See AM-RESULT earlier", "  AM-RESULT other OK"])
    expect(read(tail.replace(body, "  first\n" + line + "\n  last"))).toBeNull();
});

it("rejects malformed IDs even when the requested and displayed identifiers match", () => {
  for (const bad of ["", "one", id.slice(1), id.slice(0, -1), id + "0", "att_" + "A".repeat(32), "att_" + "g".repeat(32)])
    expect(readAgyReport("agy", bad, tail.replace(id, bad))).toBeNull();
});

it("recognizes only the two complete status tokens", () => {
  for (const status of ["", "DONE", "OK extra", "FAILED extra", "OK FAILED", "okay"])
    expect(read(tail.replace(" OK", " " + status))).toBeNull();
});
