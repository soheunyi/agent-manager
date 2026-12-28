// Codex and Claude put context around what the user typed, for the model to read. This finds the user's own part again.
// Anything that does not have exactly the known shape is left alone, so no words are ever lost.

export interface TypedMessage {
  /** Passages the user selected in an earlier answer, each with the comment they wrote on it. */
  quotes: { text: string; comment: string }[];
  files: { name: string; path: string }[];
  /** The app added what was open or selected in the editor. The user did not type that. */
  editor: boolean;
  request: string;
}

const REQUEST = /^## My request(?: for Codex)?:[ \t]*$/m;
const ANNOTATIONS = /^# Response annotations:[ \t]*\n[\s\S]*?^<response-annotations>[ \t]*\n([\s\S]*?)\n<\/response-annotations>[ \t]*$/m;
const FILES = /^# Files mentioned by the user:[ \t]*$/m;
const EDITOR = /^# Context from my IDE setup:[ \t]*$/m;
const SECTION = /^# (?:Response annotations|Files mentioned by the user|Context from my IDE setup):[ \t]*$/m;
const EDITOR_TAG = /^<(ide_opened_file|ide_selection|ide_diagnostics)>[\s\S]*?<\/\1>\s*/;
const COMMAND = /^<command-message>[^<]*<\/command-message>\s*<command-name>\/?([^<]+)<\/command-name>(?:\s*<command-args>([\s\S]*?)<\/command-args>)?\s*$/;

const startsWith = (re: RegExp, text: string): RegExpExecArray | null => {
  const m = re.exec(text);
  return m?.index === 0 ? m : null;
};

function quotesOf(json: string): TypedMessage["quotes"] | null {
  try {
    const items = JSON.parse(json) as unknown;
    if (!Array.isArray(items) || items.length === 0) return null;
    const quotes = items.map((item: { text?: unknown; annotation?: unknown } | null) => {
      if (typeof item?.text !== "string") throw new Error("not a selection");
      if (item.annotation != null && typeof item.annotation !== "string") throw new Error("not a comment");
      return { text: item.text.trim(), comment: (item.annotation ?? "").trim() };
    });
    return quotes;
  } catch {
    return null;
  }
}

/** Null for an ordinary message, and for one in a shape that is not known. */
export function parseTyped(body: string): TypedMessage | null {
  let rest = body.replace(/\r\n?/g, "\n").trim();
  const typed: TypedMessage = { quotes: [], files: [], editor: false, request: "" };

  const command = COMMAND.exec(rest);
  if (command) return { ...typed, request: `/${command[1]!.trim()} ${command[2] ?? ""}`.trim() };
  for (let tag = EDITOR_TAG.exec(rest); tag; tag = EDITOR_TAG.exec(rest)) {
    typed.editor = true;
    rest = rest.slice(tag[0].length);
  }
  if (typed.editor) return { ...typed, request: rest };

  let known = false;
  for (;;) {
    const request = startsWith(REQUEST, rest);
    if (known && (request || !rest)) return { ...typed, request: rest.slice(request?.[0].length ?? 0).trim() };
    const annotations = startsWith(ANNOTATIONS, rest);
    if (annotations) {
      const quotes = quotesOf(annotations[1]!);
      if (!quotes) return null;
      typed.quotes.push(...quotes);
      rest = rest.slice(annotations[0].length).trim();
    } else {
      const files = startsWith(FILES, rest);
      const heading = files ?? startsWith(EDITOR, rest);
      if (!heading) return null;
      const inside = rest.slice(heading[0].length);
      const ends = [REQUEST, SECTION].map((re) => re.exec(inside)?.index ?? -1).filter((i) => i >= 0);
      if (ends.length === 0) return null; // no telling where the user's words begin
      const end = Math.min(...ends);
      if (files) {
        for (const line of inside.slice(0, end).split("\n").filter((l) => l.trim())) {
          const file = /^## (.+?): (\S.*?)[ \t]*$/.exec(line);
          if (!file) return null;
          typed.files.push({ name: file[1]!, path: file[2]!.replace(/ \(lines? [\d, -]+\)$/, "") });
        }
      } else typed.editor = true;
      rest = inside.slice(end);
    }
    known = true;
  }
}

/** What the user wrote as plain text, for a search result or a title. */
export function typedText(body: string): string {
  const typed = parseTyped(body);
  if (!typed) return body;
  const parts = [
    ...typed.quotes.map((q) => [q.text && `“${q.text}”`, q.comment].filter(Boolean).join(" ")),
    typed.request,
  ].filter(Boolean);
  return (parts.length > 0 ? parts : typed.files.map((f) => f.name)).join("\n") || body;
}

/** A short name for a chat that is named after its first message: the user's words before what they were about. */
export function typedTitle(body: string): string {
  const typed = parseTyped(body);
  if (!typed) return body;
  return typed.request || typed.quotes.find((q) => q.comment)?.comment || typed.quotes[0]?.text || typed.files.map((f) => f.name).join(", ") || body;
}
