// The Markdown agents write, as plain data. Anything unknown stays text, and nothing here ever becomes HTML.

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
  | { kind: "link"; href: string; children: Inline[] };

const FENCE = /^\s*(`{3,}|~{3,})/;
const ITEM = /^(\s*)([-*+]|\d{1,4}[.)])\s+(.*)$/;
const HEADING = /^(#{1,6})\s+(.+?)\s*#*$/;
const RULE = /^\s*([-*_])(\s*\1){2,}\s*$/;
const DIVIDER = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;

const cells = (line: string): string[] =>
  line.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "").split(/(?<!\\)\|/).map((c) => c.trim().replaceAll("\\|", "|"));

export function parseBlocks(source: string): Block[] {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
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
      blocks.push({ kind: "code", text: body.join("\n") });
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

const INLINE = /(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s<>)\]]*[^\s<>)\].,;:!?'"])|\*\*(?=\S)([\s\S]*?\S)\*\*|(?<![\w*])\*(?=[^\s*])([^*\n]*?[^\s*])\*(?![\w*])/g;

export function parseInline(text: string): Inline[] {
  const out: Inline[] = [];
  let end = 0;
  for (const m of text.matchAll(INLINE)) {
    if (m.index > end) out.push({ kind: "text", text: text.slice(end, m.index) });
    end = m.index + m[0].length;
    if (m[2] !== undefined) out.push({ kind: "code", text: m[2].trim() });
    else if (m[4] !== undefined) out.push({ kind: "link", href: m[4], children: parseInline(m[3]!) });
    else if (m[5] !== undefined) out.push({ kind: "link", href: m[5], children: [{ kind: "text", text: m[5] }] });
    else if (m[6] !== undefined) out.push({ kind: "strong", children: parseInline(m[6]) });
    else out.push({ kind: "em", children: parseInline(m[7]!) });
  }
  if (end < text.length) out.push({ kind: "text", text: text.slice(end) });
  return out;
}
