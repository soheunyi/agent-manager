import { describe, expect, it } from "vitest";
import { codexRowToView } from "../server/sources/codexApp.ts";
import { parseTranscriptRecord } from "../server/transcriptIndexer.ts";

const NOW = Date.UTC(2026, 5, 10, 12);
const said = (content: unknown, more: Record<string, unknown> = {}) =>
  parseTranscriptRecord(
    { type: "user", uuid: "u1", sessionId: "s1", timestamp: "2026-06-10T10:00:00Z", message: { role: "user", content }, ...more },
    "claude", {}, "/p/s1.jsonl", 0, NOW,
  )?.body ?? null;
const text = (t: string) => ({ type: "text", text: t });
const notice = text("<system-reminder>\nThe date changed.\n</system-reminder>\n\n");

describe("a Claude message after a notice of the app", () => {
  it("keeps the message and leaves the notice out", () => {
    expect(said([notice, text("Go on with the audit")])).toBe("Go on with the audit");
    expect(said([notice, notice, text("Go on")])).toBe("Go on");
  });

  it("still leaves out what the user did not type", () => {
    expect(said([notice])).toBeNull();
    expect(said([notice, text("[Agent Manager] wake notice")])).toBeNull();
    expect(said([notice, text("Go on")], { isMeta: true })).toBeNull();
    expect(said("<system-reminder>hidden</system-reminder>")).toBeNull();
  });
});

describe("the name of a Codex chat", () => {
  const titled = (title: string, name: string | null = null) =>
    codexRowToView({ id: "t1", cwd: "/p", title, name, model: null, updated_at_ms: NOW, updated_at: 0 }, NOW).title;
  const wrapped = "# Files mentioned by the user:\n\n## clips.csv: /p/clips.csv\n\n## My request for Codex:\nCount the clips per site";

  it("comes from the user's words", () => {
    expect(titled(wrapped)).toBe("Count the clips per site");
    expect(titled(wrapped, "Clip counts")).toBe("Clip counts");
    expect(titled("Count the clips")).toBe("Count the clips");
    // A title that Codex cut short cannot be read, so it stays.
    expect(titled(wrapped.slice(0, 50))).toBe(wrapped.slice(0, 50).trim());
  });
});
