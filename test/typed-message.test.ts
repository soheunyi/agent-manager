import { describe, expect, it } from "vitest";
import { parseTyped, typedText, typedTitle } from "../shared/typedMessage.ts";

const items = [
  { id: "a-1", text: "Sites 3 and 9 have a generator.\nIt runs all night.", annotation: "Leave them out", source: { startOffset: 12, endOffset: 60 } },
  { id: "a-2", text: "The model needs 4 MB." },
];
const annotated = (json: string, request = "") =>
  `# Response annotations:\nEach item contains selected text. Include \`:codex-annotation{index="N"}\`.\n<response-annotations>\n${json}\n</response-annotations>\n\n## My request:\n${request}`;

describe("what the user typed", () => {
  it("takes selections and comments out of a Codex message, with or without a request", () => {
    const quotes = [{ text: items[0]!.text, comment: "Leave them out" }, { text: items[1]!.text, comment: "" }];
    expect(parseTyped(annotated(JSON.stringify(items)))).toEqual({ quotes, files: [], editor: false, request: "" });
    // The app trims a message, and Windows ends lines differently.
    expect(parseTyped(annotated(JSON.stringify(items)).trim().replaceAll("\n", "\r\n"))?.quotes).toEqual(quotes);
    expect(parseTyped(annotated(JSON.stringify(items), "Then rerun.\n\n## My request:\nis a heading I typed"))?.request)
      .toBe("Then rerun.\n\n## My request:\nis a heading I typed");
  });

  it("keeps a closing tag inside a selection", () => {
    const text = "a </response-annotations> b\n</response-annotations>";
    expect(parseTyped(annotated(JSON.stringify([{ text, annotation: "ok" }]), "Go"))).toMatchObject({ quotes: [{ text, comment: "ok" }], request: "Go" });
  });

  it("leaves everything it does not know as it is", () => {
    for (const body of [
      "Why does the page show <response-annotations>?",
      `Look at this:\n${annotated(JSON.stringify(items))}`,
      annotated('[{"id":"a-1","text":"cut off'),
      annotated("[]"),
      annotated('[{"id":"a-1"}]'),
      annotated('[{"text":"a","annotation":{"body":"new shape"}}]'),
      "# Response annotations:\nmy own heading",
      "# Files mentioned by the user:\n\n## notes.md: /work/notes.md",
      "# Files mentioned by the user:\n\nsomething else\n\n## My request for Codex:\nGo",
      "## My request:\nplain",
    ]) {
      expect(parseTyped(body)).toBeNull();
      expect(typedText(body)).toBe(body);
    }
  });

  it("reads attached files and hides what was open in the editor", () => {
    const body = "# Context from my IDE setup:\n\n## Active file: a.py\n\n## Open tabs:\n- a.py: src/a.py\n\n# Files mentioned by the user:\n\n## plot 1.png: /work/plot 1.png\n\n## a.py: /work/a.py (lines 3-9)\n\n## My request for Codex:\nWhat is wrong here?";
    expect(parseTyped(body)).toEqual({
      quotes: [], editor: true, request: "What is wrong here?",
      files: [{ name: "plot 1.png", path: "/work/plot 1.png" }, { name: "a.py", path: "/work/a.py" }],
    });
  });

  it("reads the editor tags and commands of Claude", () => {
    expect(parseTyped("<ide_opened_file>The user opened /work/a.py</ide_opened_file>\nFix it")).toMatchObject({ editor: true, request: "Fix it" });
    expect(parseTyped("<command-message>review</command-message>\n<command-name>/review</command-name>\n<command-args>the last change</command-args>")?.request).toBe("/review the last change");
    expect(parseTyped("<ide_opened_file> is a tag")).toBeNull();
  });

  it("names a chat after the user's words", () => {
    expect(typedTitle(annotated(JSON.stringify(items)))).toBe("Leave them out");
    expect(typedTitle(annotated(JSON.stringify(items), "Rerun"))).toBe("Rerun");
    expect(typedTitle("Audit labels")).toBe("Audit labels");
    expect(typedText(annotated(JSON.stringify(items), "Rerun"))).toContain("“The model needs 4 MB.”\nRerun");
  });
});
