// The Markdown agents write, as plain data. Anything unknown stays text, and nothing here ever becomes HTML.

import { hideMath, MATH_WORD, readMath, showSource, type Tex } from "./tex.ts";

export type Block =
  | { kind: "p" | "quote"; text: string }
  | { kind: "heading"; level: number; text: string }
  | { kind: "code"; text: string }
  /** `mark` is the item's own number, or a bullet: a list can hold both. */
  | { kind: "list"; items: { text: string; depth: number; mark: string }[] }
  | { kind: "table"; head: string[]; rows: string[][] }
  | { kind: "rule" };

export type Inline =
  | { kind: "text" | "code"; text: string }
  | { kind: "strong" | "em"; children: Inline[] }
  | { kind: "link"; href: string; children: Inline[] }
  /** A file on the computer the agent runs on. A web page may not open one, so the server does. */
  | { kind: "file"; path: string; line: string | null; children: Inline[] }
  | Tex;

const FENCE = /^\s*(`{3,}|~{3,})/;
const ITEM = /^(\s*)([-*+]|\d{1,4}[.)])\s+(.*)$/;
const HEADING = /^(#{1,6})\s+(.+?)\s*#*$/;
const RULE = /^\s*([-*_])(\s*\1){2,}\s*$/;
const DIVIDER = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;

const cells = (line: string): string[] =>
  line.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "").split(/(?<!\\)\|/).map((c) => c.trim().replaceAll("\\|", "|"));

export function parseBlocks(source: string): Block[] {
  const lines = hideMath(source.replace(/\r\n?/g, "\n")).split("\n");
  const blocks: Block[] = [];
  let para: string[] = [];
  const flush = () => {
    if (para.length > 0) blocks.push({ kind: "p", text: para.join("\n") });
    para = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const fence = FENCE.exec(line)?.[1];
    if (fence) {
      flush();
      const body: string[] = [];
      while (++i < lines.length && !lines[i]!.trimStart().startsWith(fence)) body.push(lines[i]!);
      blocks.push({ kind: "code", text: showSource(body.join("\n")) });
      continue;
    }
    if (!line.trim()) {
      flush();
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      flush();
      blocks.push({ kind: "heading", level: heading[1]!.length, text: heading[2]! });
      continue;
    }
    if (RULE.test(line)) {
      flush();
      blocks.push({ kind: "rule" });
      continue;
    }
    if (/^\s*>/.test(line)) {
      flush();
      const body: string[] = [];
      for (; i < lines.length && /^\s*>/.test(lines[i]!); i++) body.push(lines[i]!.replace(/^\s*>\s?/, ""));
      i--;
      blocks.push({ kind: "quote", text: body.join("\n").trim() });
      continue;
    }
    const next = lines[i + 1];
    if (line.includes("|") && next !== undefined && next.includes("|") && DIVIDER.test(next)) {
      flush();
      const head = cells(line);
      const rows: string[][] = [];
      for (i += 2; i < lines.length && lines[i]!.includes("|"); i++) {
        const row = cells(lines[i]!);
        rows.push(head.map((_, c) => row[c] ?? ""));
      }
      i--;
      blocks.push({ kind: "table", head, rows });
      continue;
    }
    if (ITEM.test(line)) {
      flush();
      const items: { text: string; depth: number; mark: string }[] = [];
      const indents: number[] = [];
      for (; i < lines.length; i++) {
        const row = lines[i]!;
        const at = ITEM.exec(row);
        if (at && !RULE.test(row)) {
          const indent = at[1]!.replaceAll("\t", "    ").length;
          while (indents.length > 0 && indents.at(-1)! > indent) indents.pop();
          if (indents.length === 0 || indents.at(-1)! < indent) indents.push(indent);
          items.push({ text: at[3]!, depth: indents.length - 1, mark: /\d/.test(at[2]!) ? at[2]! : "•" });
        } else if (row.trim() && /^\s+/.test(row) && !FENCE.test(row)) {
          items.at(-1)!.text += `\n${row.trim()}`;
        } else if (row.trim() || !ITEM.test(lines[i + 1] ?? "")) {
          break;
        }
      }
      i--;
      blocks.push({ kind: "list", items });
      continue;
    }
    para.push(line);
  }
  flush();
  return blocks;
}

// A target may hold spaces and one level of brackets, as in "/work/run (2)/main.pdf".
const LINK = /!?\[((?:[^[\]\n]|\[[^[\]\n]*\])*)\]\((<[^<>\n]+>|(?:[^()\n]|\([^()\n]*\))+)\)/;
const URL_TEXT = /https?:\/\/[^\s<>)\]]*[^\s<>)\].,;:!?'"]/;
// Agents write what stands in a message, so another app is only opened by name, and here only to show something.
const ZOTERO = /^zotero:\/\/(?:open-pdf|open|select)\/[^\s<>"]+$/i;
const ZOTERO_TEXT = /zotero:\/\/(?:open-pdf|open|select)\/[^\s<>)\]"]*[^\s<>)\].,;:!?'"]/;
const FILE_URL_TEXT = /file:\/\/\/[^\s<>)\]]*[^\s<>)\].,;:!?'"]/;
const INLINE = new RegExp(
  `(\`+)([^\`]|[^\`][\\s\\S]*?[^\`])\\1(?!\`)|${LINK.source}|(${URL_TEXT.source}|${ZOTERO_TEXT.source}|${FILE_URL_TEXT.source})` +
  String.raw`|\*\*(?=\S)([\s\S]*?\S)\*\*|(?<![\w*])\*(?=[^\s*])([^*\n]*?[^\s*])\*(?![\w*])|:codex-annotation\{[^{}\n]*\}|${MATH_WORD}`, "g");

const decoded = (path: string): string => {
  try {
    return decodeURIComponent(path);
  } catch {
    return path; // a plain % in a name
  }
};

/** The file a link target names, or null when it names none. */
export function fileOf(target: string): { path: string; line: string | null } | null {
  let rest = target;
  if (/^file:/i.test(rest)) {
    const local = /^file:\/\/(?:localhost)?(\/[^/].*)$/i.exec(rest);
    if (!local) return null;
    rest = local[1]!;
  } else if (!/^(?:~?\/(?!\/)|\.{1,2}\/)/.test(rest) && !/^[\w@.-][^\s:?#]*(?:\/[^\s:?#]+|\.[A-Za-z]\w{0,7})(?::\d|#|$)/.test(rest)) {
    return null;
  }
  const at = /(?::(\d+)(?::\d+)?(?:-\d+)?|#L(\d+)(?:C\d+)?(?:-L?\d+(?:C\d+)?)?)$/.exec(rest);
  if (at) rest = rest.slice(0, at.index);
  else rest = rest.replace(/(\.\w{1,8})#[^/]*$/, "$1");
  const path = decoded(rest);
  // The path is shown and copied, often into a terminal: nothing in it may break the line or hide.
  if (/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(path) || !/[^/.~]/.test(path)) return null;
  return { path, line: at?.[1] ?? at?.[2] ?? null };
}

const nameOf = (path: string): string => path.replace(/\/+$/, "").split("/").at(-1)!;

function fileLink(target: string, label: string): Inline | null {
  const file = fileOf(target);
  if (!file) return null;
  const { path, line } = file;
  const bare = label.replace(/^`+|`+$/g, "").trim();
  // A label that only repeats the path reads better as the name.
  const named = bare !== "" && bare !== target && fileOf(bare)?.path !== path;
  const suffix = line !== null && !(named && new RegExp(`(?<!\\d)${line}(?!\\d)`).test(bare)) ? `:${line}` : "";
  const children: Inline[] = named ? parseInline(label) : [{ kind: "text", text: nameOf(path) }];
  return { kind: "file", path, line, children: suffix ? [...children, { kind: "text", text: suffix }] : children };
}

function linkOf(label: string, inside: string): Inline | null {
  const target = inside.trim().replace(/\s+(?:"[^"]*"|'[^']*')$/, "").replace(/^<(.*)>$/, "$1").trim();
  if (/^https?:\/\/[^\s]+$/i.test(target) || ZOTERO.test(target)) return { kind: "link", href: target, children: label ? parseInline(label) : [{ kind: "text", text: target }] };
  return fileLink(target, label);
}

/** The words alone, for one line of text or inside a button. */
export const plainText = (text: string): string =>
  parseInline(hideMath(text)).map(function words(part: Inline): string {
    return "children" in part ? part.children.map(words).join("") : part.kind === "math" ? part.tex : part.text;
  }).join("");

const stands = (part: Inline | undefined): boolean => part?.kind === "math" && part.display;

export function parseInline(text: string): Inline[] {
  const out: Inline[] = [];
  let end = 0;
  for (const m of text.matchAll(INLINE)) {
    let part: Inline | null;
    if (m[2] !== undefined) part = { kind: "code", text: showSource(m[2]).trim() };
    else if (m[4] !== undefined) part = linkOf(m[3]!, showSource(m[4]));
    else if (m[5] !== undefined) {
      const url = showSource(m[5]);
      part = url.startsWith("file:") ? fileLink(url, "") : { kind: "link", href: url, children: [{ kind: "text", text: url }] };
    }
    else if (m[6] !== undefined) part = { kind: "strong", children: parseInline(m[6]) };
    else if (m[7] !== undefined) part = { kind: "em", children: parseInline(m[7]) };
    else if (m[0].startsWith("\uE000")) part = readMath(m[0]);
    else {
      // Codex marks which comment of the user it answers.
      const n = /\bindex="?(\d+)/.exec(m[0])?.[1];
      part = n ? { kind: "strong", children: [{ kind: "text", text: `Comment ${n}` }] } : { kind: "text", text: "" };
    }
    if (!part) continue; // it stays in the text before the next match
    if (m.index > end) out.push({ kind: "text", text: text.slice(end, m.index) });
    end = m.index + m[0].length;
    out.push(part);
  }
  if (end < text.length) out.push({ kind: "text", text: text.slice(end) });
  // A formula on its own line brings its own space, so the line breaks beside it would leave gaps.
  return out.flatMap((part, i): Inline[] => {
    if (part.kind !== "text") return [part];
    let words = part.text;
    if (stands(out[i - 1])) words = words.trimStart();
    if (stands(out[i + 1])) words = words.trimEnd();
    return words || !part.text ? [{ kind: "text", text: words }] : [];
  });
}
