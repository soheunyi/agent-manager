// Notes mentioned in a message: which words are sent, and when they may change. All notes are made up.

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { AtlasNote } from "../shared/projectAtlas.ts";
import { MentionChips } from "../web/src/overview/MentionChips.tsx";
import { MessageBox } from "../web/src/overview/MessageBox.tsx";
import { hintsOf, MAX_TEXT, mentionOf, renewed, stateOf, withMention, withNotes, withoutMention, type Mention } from "../web/src/research/mention.ts";

const note = (id: string, text: string, more: Partial<AtlasNote> = {}): AtlasNote => ({ id, text, x: 0, y: 0, color: "", group: null, files: [], history: [], ...more });
const of = (id: string, text: string, root = "/p"): Mention => mentionOf(note(id, text), root);

describe("a mentioned note", () => {
  it("takes the title and the words, and nothing that is behind the note", () => {
    const m = mentionOf(note("a", "# Dry *soil*\n\nWater less.\n", { files: ["private/data.csv"], history: ["2026-01-01_secret.md"] }), "/p");
    expect(m).toEqual({ id: "a", root: "/p", title: "Dry soil", text: "# Dry *soil*\n\nWater less." });
    expect(withNotes("Why?", [m])).toBe("Why?\n\nNote from the research map, for reference:\n\n@Dry soil\n\n> # Dry *soil*\n>\n> Water less.");
  });

  it("is there once and keeps its words until the user takes the new ones", () => {
    const first = withMention([], of("a", "One\nold"));
    const again = withMention(first, of("a", "One\nnew"));
    expect(again).toBe(first);
    expect(renewed(again, of("a", "One\nnew"))[0]!.text).toBe("One\nnew");
    // The same ID on the map of another project is another note.
    expect(withMention(first, of("a", "One", "/q"))).toHaveLength(2);
    expect(withoutMention(withMention(first, of("b", "Two")), of("a", ""))).toEqual([of("b", "Two")]);
    expect(withMention([], of("a", "  \n"))).toEqual([]);
  });

  it("knows what became of the note", () => {
    const m = of("a", "One");
    expect(stateOf(m, "/p", [note("a", "One\n")])).toBe("same");
    expect(stateOf(m, "/p", [note("a", "One more")])).toBe("changed");
    expect(stateOf(m, "/p", [note("b", "One")])).toBe("gone");
    expect(stateOf(m, "/q", [])).toBeNull();
    expect(stateOf(m, null, [])).toBeNull();
  });

  it("tells notes with one title apart, on the page and in the message", () => {
    const twins = [of("a", "Soil\nWet side"), of("b", "Soil\nDry side"), of("c", "Rain")];
    expect(hintsOf(twins)).toEqual(["Wet side", "Dry side", null]);
    expect(hintsOf([of("a", "Soil"), of("b", "Soil\nDry side")])).toEqual(["1", "2"]);
    expect(hintsOf([of("a", "Soil\nSame"), of("b", "Soil\nSame")])).toEqual(["1", "2"]);
    const sent = withNotes("Compare", twins);
    expect(sent).toContain("Notes from the research map");
    expect(sent.match(/^@.*$/gm)).toEqual(["@Soil (Wet side)", "@Soil (Dry side)", "@Rain"]);
    expect(withNotes("Alone", [])).toBe("Alone");
  });
});

describe("the message box with notes", () => {
  const box = (draft: string, mentions: Mention[]) => renderToStaticMarkup(createElement(MessageBox, {
    targets: [{ workstreamId: "w", ideaId: null, placeKind: "main", ideaName: null, liveSessionId: null, livePaneId: null, agent: { id: "m", key: "k", kind: "claude", source: "claude-app", title: "Main" } }] as never,
    selectedIdeaId: null, draft, onDraft: () => {}, onSent: () => {}, mentions, onMentions: () => {}, noteNow: () => ({ state: "same" as const }),
  }));
  const canSend = (html: string) => !/<button[^>]*class="ov-send"[^>]*disabled/.test(html);

  it("sends only with words of the user's own", () => {
    expect(canSend(box("", [of("a", "One")]))).toBe(false);
    expect(box("", [of("a", "One")])).toContain("Write a message about this note");
    expect(canSend(box("Why?", [of("a", "One")]))).toBe(true);
  });

  it("counts the notes in the length of a message, and never cuts one", () => {
    const room = MAX_TEXT - withNotes("Why?", [of("a", "x")]).length + 1;
    expect(canSend(box("Why?", [of("a", "x".repeat(room))]))).toBe(false);
    expect(box("Why?", [of("a", "x".repeat(room + 40))])).toContain("Shorten it or remove a note.");
    expect(canSend(box("y".repeat(MAX_TEXT), []))).toBe(true);
    expect(canSend(box("y".repeat(MAX_TEXT + 1), []))).toBe(false);
  });

  it("warns on the note itself when it was changed or deleted", () => {
    const chip = (state: "same" | "changed" | "gone" | null) => renderToStaticMarkup(createElement(MentionChips, { mentions: [of("a", "One")], noteNow: () => ({ state }), onRemove: () => {}, onRenew: () => {} }));
    expect(chip("changed")).toContain("Changed");
    expect(chip("gone")).toContain("Deleted");
    for (const calm of [chip("same"), chip(null)]) expect(calm).not.toMatch(/Changed|Deleted/);
    expect(chip("same")).toContain('aria-label="Remove the note: One"');
  });
});
