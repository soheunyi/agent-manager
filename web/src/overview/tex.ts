// Finds the LaTeX in a message. Pure, so it is unit-tested. Anything doubtful or unfinished stays text.

/** A formula on its own line, or one inside a sentence. `source` is what was written, for when it cannot be typeset. */
export interface Tex {
  kind: "math";
  tex: string;
  display: boolean;
  source: string;
}

const ENVIRONMENT = /\\begin\{((?:equation|align|alignat|gather|multline)\*?)\}/y;
const DOLLAR = /\$(?!\s)((?:\\.|[^$\\\n])+)\$(?![\w{($])/y;
const FENCE_LINE = /\n[ \t]*(?:`{3}|~{3})/;
const EMPTY_LINE = /\n[ \t]*\n/;

/** Two dollar signs are often money or shell variables: "$20 (about 30 CA$)" and "${HOME}/$". */
function looksMath(tex: string): boolean {
  if (/^\{[A-Za-z_]\w*\}/.test(tex)) return false;
  return /[\\^_={}<>]/.test(tex) || /^[A-Za-z]+$/.test(tex) || !/[A-Za-z]{2,}(?!\()/.test(tex);
}

/** On one line, as TeX reads it: a line break is a space, and a comment ends with its line. */
const flat = (tex: string, quoted: boolean): string =>
  tex.split("\n").map((line) => (quoted ? line.replace(/^\s*>/, "") : line).replace(/(?<!\\)%.*$/, "").trim()).filter(Boolean).join(" ");

/** The text with its formulas taken out. Everything else stays exactly as written, code too. */
export function splitMath(text: string): (string | Tex)[] {
  const out: (string | Tex)[] = [];
  let end = 0;
  let i = 0;
  const missing = new Set<string>(); // closers with none left, so that a long text is not searched again and again
  const find = (closer: string, from: number): number => {
    if (missing.has(closer)) return -1;
    for (let at = text.indexOf(closer, from); at >= 0; at = text.indexOf(closer, at + 1)) {
      let slashes = 0;
      while (text[at - 1 - slashes] === "\\") slashes++;
      if (slashes % 2 === 0) return at;
    }
    missing.add(closer);
    return -1;
  };
  const lead = () => text.slice(text.lastIndexOf("\n", i - 1) + 1, i);
  const take = (body: string, length: number, display: boolean) => {
    const tex = flat(body, /^\s*>/.test(lead()));
    if (!tex) return false;
    if (i > end) out.push(text.slice(end, i));
    out.push({ kind: "math", tex, display, source: text.slice(i, i + length) });
    i = end = i + length;
    return true;
  };
  /** Takes everything up to the closer. A paragraph break inside it means that the opener was not one. */
  const until = (open: number, closer: string, display: boolean, check: (body: string) => boolean) => {
    const at = find(closer, i + open);
    if (at < 0) return false;
    const body = text.slice(i + open, at);
    return !FENCE_LINE.test(body) && check(body) && take(body, at + closer.length - i, display);
  };
  const oneParagraph = (body: string) => !EMPTY_LINE.test(body);

  for (;;) {
    const next = text.slice(i).search(/[`~\\$]/);
    if (next < 0) break;
    i += next;
    const c = text[i]!;
    if (c === "`" || c === "~") {
      let n = 1;
      while (text[i + n] === c) n++;
      const run = c.repeat(n);
      if (n >= 3 && /^[\s>]*$/.test(lead())) {
        const close = new RegExp(`\\n[\\s>]*${run}`).exec(text.slice(i + n));
        i = close ? i + n + close.index + close[0].length : text.length;
      } else {
        const close = c === "`" ? new RegExp(`(?<!\`)${run}(?!\`)`).exec(text.slice(i + n)) : null;
        i += n + (close ? close.index + n : 0);
      }
    } else if (c === "\\") {
      ENVIRONMENT.lastIndex = i;
      const name = ENVIRONMENT.exec(text)?.[1];
      if (text[i + 1] === "[" ? until(2, "\\]", true, () => true)
        : text[i + 1] === "(" ? until(2, "\\)", false, oneParagraph)
        : name !== undefined && (() => {
          const closer = `\\end{${name}}`;
          const at = find(closer, i);
          return at >= 0 && !FENCE_LINE.test(text.slice(i, at)) && take(text.slice(i, at + closer.length), at + closer.length - i, true);
        })()) continue;
      i += 2; // an escaped character opens nothing
    } else if (text[i + 1] === "$") {
      const alone = /^[\s>]*$/.test(lead());
      if (text[i + 2] === "$" || !until(2, "$$", true, (body) => oneParagraph(body) && (alone || looksMath(body.trim())))) {
        while (text[i] === "$") i++;
      }
    } else {
      DOLLAR.lastIndex = i;
      const m = /[\w$]/.test(text[i - 1] ?? "") ? null : DOLLAR.exec(text);
      if (!m || /\s$/.test(m[1]!) || !looksMath(m[1]!) || !take(m[1]!, m[0].length, false)) i++;
    }
  }
  if (end < text.length) out.push(text.slice(end));
  return out;
}

// Markdown gives meaning to characters that formulas are full of: * _ | > and line breaks. So each formula travels
// through the Markdown rules as one word of private characters and digits, and is read back at the end.
const WORD = /\uE000([01])([0-9a-f]+)\uE001([0-9a-f]*)\uE002/;
export const MATH_WORD = WORD.source;
const pack = (s: string) => Array.from({ length: s.length }, (_, i) => s.charCodeAt(i).toString(16).padStart(4, "0")).join("");
const unpack = (s: string) => (s.match(/.{4}/g) ?? []).map((h) => String.fromCharCode(parseInt(h, 16))).join("");

export const hideMath = (text: string): string =>
  splitMath(text).map((p) => (typeof p === "string" ? p : `\uE000${p.display ? 1 : 0}${pack(p.tex)}\uE001${pack(p.source)}\uE002`)).join("");

export function readMath(word: string): Tex | null {
  const m = WORD.exec(word);
  return m && { kind: "math", display: m[1] === "1", tex: unpack(m[2]!), source: unpack(m[3]!) };
}

/** What was written, for the places that show source. */
export const showSource = (text: string): string => text.replace(new RegExp(WORD, "g"), (word) => readMath(word)!.source);
