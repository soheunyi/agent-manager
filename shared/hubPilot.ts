// Contracts of the Hub pilot (docs/hub-pilot.md): a one-way copy of a project on the Hub, private requests from
// the phone, one temporary assistant and its handback to the laptop's Main.
//
// Nothing here runs by itself. There is no route, store, timer or setting, and the page can import this file.
// The laptop registry stays authoritative. No type here changes a Main, a note or a History record.

import { uniqueId, validText } from "./hubProtocol.ts";

export const HUB_PILOT = "atlas-hub-pilot-v1";

// ---- Who may do what --------------------------------------------------------------------------------------

/** The server builds this from a verified credential. Never read it from a request body. */
export type PilotPrincipal =
  /** A phone with a live credential and its own pilot grant. A machine control grant is not enough. */
  | { kind: "owner"; phoneId: string }
  /** The laptop, by its device credential. */
  | { kind: "source"; machine: string }
  | { kind: "assistant"; sessionId: string; projectId: string };

const ACTIONS = {
  owner: ["context:read", "conversation:read", "handback:read", "request:write", "task:approve"],
  source: ["context:write", "handback:accept"],
  assistant: ["context:read", "conversation:read", "handback:read", "reply:write", "task:write", "handback:write"],
} as const;
export type PilotAction = (typeof ACTIONS)[keyof typeof ACTIONS][number];

/** What the action touches. Look it up in stored records, never in the request body. */
export interface PilotTarget {
  projectId: string;
  /** The session that owns the record, or null if none does. */
  sessionId: string | null;
  /** The laptop that the operator allowed on this Hub, or null before that. It does not come from a ContextHead. */
  source: string | null;
}

/** An assistant can read its project, including a handback that waits, but writes only in its own session. */
export function mayPilot(who: PilotPrincipal, action: PilotAction, target: PilotTarget): boolean {
  if (!(ACTIONS[who.kind] as readonly string[]).includes(action)) return false;
  if (who.kind === "source") return who.machine === target.source;
  if (who.kind === "owner") return true;
  return who.projectId === target.projectId && (action.endsWith(":read") || who.sessionId === target.sessionId);
}

// ---- The copy of a project, laptop to Hub -----------------------------------------------------------------
//
// The Hub gets a projection, never a source file. The bytes, names, paths, revisions and digests of the sources stay
// on the laptop. There is no raw form to fall back to.

/** `seq` orders the versions of one project. `digest` is contextDigest(), or REVOKED. */
export interface ContextVersion {
  seq: number;
  digest: string;
}
export const REVOKED = "revoked";

/** One projected text. IDs are those of the laptop's source reader, so no file name or note field is needed. */
export interface ContextItem {
  kind: "history" | "current" | "note";
  /** "record-" or "note-" and a hash, or "current". The same through edits. */
  id: string;
  /** Of the projected text in UTF-8, as projectText() returned it. */
  bytes: number;
  sha256: string;
  /** How many local paths and names projectText() replaced. The page shows this. */
  cuts: number;
  /** IDs of History items that this one names. */
  links: string[];
  /** For History only, otherwise null. */
  record: { date: string; significance: "major" | "standard" | "minor" | ""; superseded: boolean } | null;
}

/** Sources that cannot be projected. It has no names, because a name can be private too. The laptop shows which ones. */
export interface ContextOmission {
  kind: "history" | "current" | "notes";
  reason: "too-large" | "link" | "not-text" | NotProjected;
  count: number;
}

export const PATH_CUT = "[local path left out]";
export const NAME_CUT = "[History name left out]";
/** In a projected text, a reference to a History item of the same copy: this and its ID. */
export const RECORD_REF = "atlas-record:";
const SECRET_LIKE = new RegExp(
  [
    "-----BEGIN [A-Z ]*PRIVATE KEY",
    "\\b(?:am[dpr]_[0-9a-f]{64}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_\\w{30,}|sk-[\\w-]{20,}|AKIA[0-9A-Z]{16}|xox[abprs]-[\\w-]{10,}|hf_[A-Za-z0-9]{30,}|AIza[\\w-]{35})",
    "\\bBearer\\s+[\\w.~+/-]{8,}",
    // The desktop sign-in of Atlas is "?token=" and 64 hex characters, with no prefix of its own.
    "token[\"']?\\s*(?:[:=]|%3D)\\s*[\"']?[\\w.~+/%-]{16,}",
    "\\b(?:password|passwd|api[_-]?key|secret[_-]?key|access[_-]?token)[\"']?\\s*[:=]\\s*[\"']?[^\\s\"']{8,}",
  ].join("|"),
  "i",
);

// Where a local path starts, and where the name of a dated record does (also percent-encoded or with a Markdown escape).
const PLACE = String.raw`(?<![\w.~/-])(?:(?:file:\/\/)?\/(?:Users|home|private|Volumes|var|tmp|root|opt|mnt|data|scratch)\/|~\/)`;
const DAY = String.raw`\d{4}-\d\d-\d\d(?:\\?_|%5F)`;
const END = String.raw`(?:\.|%2E)md(?![0-9a-z])`;
const LOCAL = new RegExp(PLACE, "i");
const PARENT = /(?:\\?\.|%2e){2}/i;

/** Read a relative destination from project-history/, one level below the
 * project root. Only inspect its components, without opening or rewriting it. */
function leavesProject(destination: string): boolean {
  if (!PARENT.test(destination) || /^(?:\/|[a-z][a-z0-9+.-]*:)/i.test(destination)) return false;
  const path = destination.split(/[?#]/, 1)[0]!.replace(/\\([./])/g, "$1")
    .replace(/%2e/gi, ".").replace(/%2f/gi, "/");
  let depth = 1;
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    depth += part === ".." ? -1 : 1;
    if (depth < 0) return true;
  }
  return false;
}

// A command or path list can contain multiple destinations. Start each
// value at History depth, including quoted assignments. If one leaves the
// project, hold the text. The boundaries of that entry may be ambiguous.
function relativePath(value: string): "inside" | "outside" | "unclear" {
  if (!PARENT.test(value)) return "inside";
  if (/^(?:[a-z][a-z0-9+.-]*:)?\/\/\S+$/i.test(value)) return "inside";
  // Split option assignments at a word boundary. An '=' in a folder
  // name must not erase the preceding parent steps.
  const fields = value.split(/(?:^|\s)[\w.-]+=|:(?!\/\/)/);
  if (fields.length === 1 && leavesProject(value)) return "outside";
  for (const field of fields) {
    const item = field.trim().replace(/^["']|["']$/g, "");
    if (leavesProject(item) || item.split(/[\s"'=;,]+/).some(leavesProject)) return "unclear";
  }
  return "inside";
}

const DATED = new RegExp(DAY, "i");
const HAS_END = new RegExp(END, "i");
const ENDS = new RegExp(END, "gi");
/** Also with a place in the page after it. */
const ENDS_WITH = new RegExp(`${END}(?:[#?].*)?$`, "i");
const OWN_FOLDER = /^(?:\.\/)?(?:project-history\/)?$/;
// What can follow a name without a space and is not a part of it: a line number, a Korean particle and punctuation.
const AFTER = String.raw`(?::\d+(?:[-:]\d+)?)?(?:['’]s)?(?:에서|에는|에도|에|의|은|는|이|가|을|를|과|와|으로|로|도|만|까지|부터|처럼|보다){0,2}[*_~.,;:!?…]*$`;
const NAME_END = new RegExp(`(?<=${END})${AFTER}`, "i");
const STEM = new RegExp(String.raw`^${DAY}(?:\\?\[superseded\\?\](?:\\?_)?|\\[^0-9a-z\s]|[^\s/\\${"`"}"'<>()[\],;:#?.])+?(?=${AFTER}|["'),;:#?.])`, "i");
const NEXT_NAME = String.raw`(?<=${END})[,;+&]+(?=(?:\./)?(?:project-history/)?${DAY})`;
const SPLIT = new RegExp(NEXT_NAME, "iy");
const LIST = new RegExp(NEXT_NAME, "i");
// A file name with an extension, or a folder and what is in it. Words before it count only if they look like a name.
const MORE_PATH = /[ \t]+(?:[A-Z0-9][^\s/`"'<>()|[\]]*[ \t]+){0,5}(?!https?:|and\/or|\d+\/\d+(?!\S)|\d{4}-\d\d-\d\d|[./~([`"'<*|-])(?=[^\s/]+\/|\S*\.[A-Za-z][A-Za-z0-9]{1,5}[.,;:!?)]*(?:\s|$))/y;
const MORE_NAME = new RegExp(String.raw`[ \t]+(?:[A-Z0-9][^\s/${"`"}"'<>()|[\]]*[ \t]+){0,5}(?![./~([${"`"}"'<*|-]|${DAY})(?=[^\s/]*${END})`, "y");
/** Here a name with spaces cannot go on: another reference starts, or a new sentence does. */
const STOP = /[`"<>|]|\]\(|https?:|[.!?。][)"'*\]]*\s+(?=[\p{Lu}\p{Lo}])/gu;
/**
 * What can follow a closing sign without a space: other signs and then nothing, a comma, the next item in signs of its
 * own, a line number, a letter that is not ASCII, or the address of a link.
 */
const LOOSE = /[)\]}"'`”’」』）》*_~.:!?…]*(?:(?<=:)\d|(?<=\])[([]|[,;](?=[\s"'`“‘「『（《([<]|$)|[/&+]+["'`“‘「『《[<]|[|<>—–\s]|(?![A-Za-z])\p{L}|$)/uy;
const SENTENCE = /[.!?。]\s/;
/** What an earlier round put in, or the laptop did. More of a name or a path can still be behind it. */
const MARK = /\[(?:local path|History name) left out\]|atlas-record:[\w-]+/i;
// A wiki link or angle destination holds one target. A code span may
// explicitly list several, but every entry must stand on its own.
const SIMPLE_RECORD = new RegExp(String.raw`^(?:\./)?(?:project-history/)?${DAY}[^\s/,;+&]*${END}$`, "i");
const isMark = (s: string) => s.match(MARK)?.[0] === s;
function explicitList(text: string, projected: boolean) {
  const items = text.split(/[,;+&]+/);
  return items.length > 1 && items.every(item => projected ? isMark(item.trim()) : SIMPLE_RECORD.test(item.trim()));
}

// Allow for a percent-encoded filename as well as a literal one. Bound the
// search for a *known* record. Never use that limit to bless an unknown suffix.
const LONGEST = 255 * 12;
const PARTICLE = String.raw`(?:에서|에는|에도|에|의|은|는|이|가|을|를|과|와|으로|로|도|만|까지|부터|처럼|보다)`;
const AFTER_REFERENCE = new RegExp(String.raw`^(?::\d+(?:[-:]\d+)?)?${PARTICLE}{0,2}`, "u");
function separated(gap: string) {
  const join = gap.replace(AFTER_REFERENCE, "").trim();
  return !join || /^(?:[,;+&]+|and|or|vs\.?|then|from|to|with|및|또는|그리고|→|->)$/iu.test(join);
}
const VERB = "is|are|was|were|has|had|have|does|did|can|will|should|says|said|shows|showed|gives|gave|contains|uses|used|replaces|replaced";
// Punctuation and a capital letter alone can be part of a filename. Keep a
// separate file reference introduced explicitly in the next sentence.
const READ_FILE = /[.!?。]\s+(?:see|read|open|check|consult|compare|refer to)\s+[^\s/]*$/iu;
const CONTRAST = /^,\s+(?:not|rather than)\s+[^\s/]+$/iu;
const KOREAN_SENTENCE = new RegExp(String.raw`^${PARTICLE}{1,2}\s+.+[.!?。]\s+[^\s/]+$`, "u");
const PREDICATE = new RegExp(String.raw`^\s+(?:${VERB})\b`, "iu");
/** After a path, before a later word such as "train/val", which can be a folder or only two words. */
const FOLDER_OVER = new RegExp(String.raw`^[*_~)\]]*\s+(?:${VERB}|with)(?![\w-])`, "iu");
const FILE = /\.[A-Za-z][A-Za-z0-9]{0,5}$/;
const NO_FILE = /^(?:https?:.*|and\/or|\d+\/\d+|e\.g|i\.e|a\.k\.a|[ap]\.m)$/i;
const PAIRS: Readonly<Record<string, string>> = { "(": ")", "[": "]", "“": "”", "‘": "’", "「": "」", "『": "』", "（": "）", "《": "》" };
const CLOSERS = Object.values(PAIRS).join("");
const at = (re: RegExp, text: string, i: number): RegExpExecArray | null => {
  re.lastIndex = i;
  return re.exec(text);
};

/** What only the laptop knows. Nothing in it is sent. */
export interface ProjectionInput {
  /** The item ID of a record in this copy, by its file name, or null. See recordResolver(). */
  record: (name: string) => string | null;
  /** Exact credentials of this machine. A bare one in a text looks like any hash, so only its value finds it. */
  secrets: readonly string[];
}
export interface Projected {
  text: string;
  cuts: number;
}
/** "unclear-path": nobody can say where a local path or a dated name ends. The user can put it in backticks. */
export type NotProjected = "secret-like" | "unclear-path";

/**
 * The only way from a source text to the Hub. A reference to a record of this copy becomes RECORD_REF and its ID.
 * Any other local path or dated file name becomes PATH_CUT or NAME_CUT, which the reader sees. It is replaced as a
 * whole or not at all. If the text looks like it holds a credential, or the end of a path is not clear, this gives the
 * reason and nothing of the text is sent, because a cut could leave a part behind.
 * It knows common forms only, so a clean result does not prove that a text is harmless.
 */
export function projectText(source: string, { record, secrets }: ProjectionInput): Projected | NotProjected {
  if (SECRET_LIKE.test(source) || secrets.some((secret) => secret !== "" && source.includes(secret))) return "secret-like";
  let cuts = 0;
  const lines: string[] = [], all = source.split("\n");
  for (let [i, line] of all.entries()) {
    // A replacement can uncover a path that touched it, so go on until nothing changes. Each round leaves fewer.
    while (LOCAL.test(line) || PARENT.test(line) || DATED.test(line) || MARK.test(line)) {
      const next = projectLine(line, all[i + 1] ?? "", record);
      if (!next) return "unclear-path";
      cuts += next.cuts;
      if (next.text === line) break;
      line = next.text;
    }
    lines.push(line);
  }
  return { text: lines.join("\n"), cuts };
}

/** Null if the end of something is not clear. `below` is the next line. */
function projectLine(line: string, below: string, record: ProjectionInput["record"]): Projected | null {
  const { pair, quotes, extra, last, inside } = signs(line);
  const starts = new RegExp(`(?<mark>${MARK.source})|(?<path>${PLACE})|(?<parent>${PARENT.source})|(?<day>${DAY})|\\]\\(`, "gi");
  let text = "", done = 0, cuts = 0, stop = -1, md = -1, checkedPath = 0;
  const put = (start: number, end: number, { by, keep }: Replacement) => {
    text += line.slice(done, start) + by + keep;
    if (by === PATH_CUT || by === NAME_CUT) cuts++;
    done = starts.lastIndex = end;
  };

  /** The sign that closes the one at `open`, if that one starts a quote or a bracket. `sure`: nothing speaks against it. */
  const closing = (open: number): { end: number; sure: boolean } | null => {
    const sign = line[open] ?? "";
    const sure = (end: number, next: number, left: number) => ({ end, sure: left % 2 === 0 && Boolean(at(LOOSE, line, next)) });
    if (sign in PAIRS) {
      // "](<" ends with ">", whatever is in between. "[[" ends with "]]".
      const angle = sign === "(" && line[open - 1] === "]" && line[open + 1] === "<" ? line.indexOf(">", open) : -1;
      const end = angle < 0 ? pair.get(open) : (/^(?:\s+(?:"[^"]*"|'[^']*'|\([^()]*\)))?\s*\)/.exec(line.slice(angle + 1, angle + 1000))?.[0].length ?? NaN) + angle;
      if (end === undefined) return null;
      const double = sign === "[" && line[open - 1] === "[" && pair.has(open - 1) && pair.get(open - 1) !== end + 1;
      return Number.isNaN(end) ? { end: angle, sure: false } : sure(end, end + 1, double || extra > end ? 1 : 0);
    }
    if (sign === "<") {
      const end = line.indexOf(">", open);
      return end < 0 ? null : sure(end, end + 1, 0);
    }
    const run = sign === "`" ? /`*$/.exec(line.slice(Math.max(0, open - 20), open + 1))![0] : sign;
    const all = quotes.get(run) ?? [];
    for (let i = after(all, open); i < all.length; i++) {
      const next = all[i]! + run.length;
      if (sign === "`" || !/[A-Za-z0-9_]/.test(line[next] ?? "")) return sure(all[i]!, next, sign !== "`" && line[next] === sign ? 1 : all.length - i - 1);
    }
    return null;
  };

  /** The end of a name that has no sign around it. `spaced`: it has a bracket with a space in it. */
  const bare = (from: number): { end: number; spaced: boolean } => {
    let i = from, spaced = false;
    for (; i < line.length; i++) {
      const c = line[i]!;
      if (c === "\\" && /[^0-9a-z]/i.test(line[i + 1] ?? "a")) { i++; continue; }
      if (/[\s`"<>|]/.test(c)) break;
      if (/['’]/.test(c) && isApostrophe(line, i)) continue;
      if (c === "'" || CLOSERS.includes(c)) break;
      const close = c in PAIRS ? pair.get(i) : undefined;
      if (close !== undefined) {
        spaced ||= /\s/.test(line.slice(i, close));
        i = close;
      } else if (/[,;+&]/.test(c) && at(SPLIT, line, i)) break;
    }
    return { end: i, spaced };
  };
  // Balanced brackets within a folder name still belong to the path.
  const firstComponent = (at: number) => {
    while (at > done) {
      const c = line[at - 1]!;
      const open = CLOSERS.includes(c) ? pair.get(at - 1) : undefined;
      if (open !== undefined && open >= done) { at = open; continue; }
      if (/[\s`"'<>()[\]|“”‘’「」『』（）《》:=,;]/.test(c)) break;
      at--;
    }
    return at;
  };
  /** The sign that ended the name can be a part of it: it closes nothing, or more follows without a space. */
  const broken = (end: number) => {
    const sign = line[end] ?? " ", all = /["'`]/.test(sign) ? quotes.get(/`*/.exec(line.slice(end, end + 20))![0] || sign) : undefined;
    if (all ? after(all, end - 1) % 2 === 0 : CLOSERS.includes(sign) && !pair.has(end)) return true;
    return !/[\s,;+&]/.test(sign) && !at(LOOSE, line, end);
  };
  /** Where the next ".md" from here on is, and where a name that started before must have ended. Both only move on. */
  const nextEnd = (from: number) => (md < from ? (md = at(ENDS, line, from)?.index ?? Infinity) : md);
  const nextStop = (from: number) => (stop < from ? (stop = at(STOP, line, from)?.index ?? Infinity) : stop);

  /** A bracket opens right here, and nothing tells which one closes it. */
  const unclosed = (start: number) => {
    const sign = line[start - 1] ?? "";
    return sign in PAIRS && !pair.has(start - 1) && ((sign === "(" && line[start - 2] === "]") || (last.get(PAIRS[sign]!) ?? -1) > start);
  };

  /** Bounds of the delimiter immediately around the current reference. */
  let own = { start: 0, end: 0 };
  /** The sign that closes what is open at `i`, or the end of the line. */
  const scope = (i: number) => {
    // The sign right before a reference closes as closing() says, also with one more quote in between.
    if (i >= own.start && i < own.end) return own.end;
    let end = inside(i);
    for (const all of quotes.values()) {
      const next = after(all, i - 1);
      if (next % 2 === 1 && all[next]! < end) end = all[next]!;
    }
    return end;
  };
  /** In signs of its own that opened after `from`, so it is no part of what ended there. */
  const apart = (from: number, i: number) => {
    const end = scope(i);
    return end < line.length && end !== scope(from) && end > i;
  };
  const table = /^\s*\|.*\|\s*$/.test(line);
  /** Another ".md" that could be the real end of a name that seems to end at `from`. -1: none. */
  const laterName = (from: number): number => {
    const end = scope(from);
    for (let i = nextEnd(from); i < end; i = at(ENDS, line, i + 1)?.index ?? Infinity) {
      // A file name has no slash. A pipe alone is legal in a name.
      const between = line.slice(from, i);
      if (between.includes("/") || (table && /\s\|\s/.test(between))) return -1;
      if (!apart(from, i)) return i;
    }
    return -1;
  };
  /** "**name**" shows the end too. */
  const bold = (start: number, end: number) => {
    const stars = /\*{0,3}$/.exec(line.slice(Math.max(0, start - 3), start))![0];
    return stars !== "" && line.startsWith(stars, end) && /^(?:[\s.,;:!?)]|$)/.test(line.slice(end + stars.length, end + stars.length + 1)) && !/[\s*]/.test(line[end - 1]!);
  };
  /** In "a (b)/c" the brackets can belong to a path. A link of its own
   * or a separate record is different. Inspect the same tail after a cut. */
  const bracketTail = (from: number) => {
    const space = /^[ \t]+/.exec(line.slice(from))?.[0];
    if (!space) return false;
    const open = from + space.length, sign = line[open];
    if (sign === "/") return !LOCAL.test(line.slice(open, open + 16)) && /\S/.test(line[open + 1] ?? "");
    if (sign !== "(" && sign !== "[") return false;
    const close = pair.get(open);
    if (!close) return false;
    const content = line.slice(open + 1, close), after = line.slice(close + 1, close + 64);
    if (sign === "[" && /^[([]/.test(after)) {
      const address = pair.get(close + 1);
      return address === undefined || /^\s*\/\S/.test(line.slice(address + 1, address + 32));
    }
    if (/^[ \t]*\/\S|^\.[a-z0-9]|^[\p{L}\d_-]/iu.test(after)) return true;
    return !MARK.test(content) && !DATED.test(content) && !LOCAL.test(content) &&
      (HAS_END.test(content) || FILE.test(content) || /[^/\s]\/[^/\s]/.test(content));
  };
  const prose = (from: number, end: number, kind: "record" | "stem" | "cut") => {
    if (!Number.isFinite(end) || end < 0) return false;
    const before = line.slice(from, end);
    return (kind !== "cut" && PREDICATE.test(before) && READ_FILE.test(before)) ||
      KOREAN_SENTENCE.test(before) || (kind === "record" && CONTRAST.test(before));
  };
  const tight = (start: number) => line[start - 1] === "`" ? "code" :
    line[start - 1] === "<" ? "angle" : line.slice(start - 2, start) === "[[" ? "wiki" : null;
  // The first parent component or a leftover replacement may be in the
  // middle of a target containing spaces. Recover the enclosing bounds.
  const enclosedTarget = (i: number) => {
    const end = inside(i), open = pair.get(end);
    if (open !== undefined && line[open] === "[" && pair.get(open - 1) === end + 1 && line[open - 1] === "[")
      return { start: open + 1, end };
    for (const [sign, positions] of quotes) {
      if (sign[0] !== "`") continue;
      const next = after(positions, i);
      if (next % 2 && next < positions.length) return { start: positions[next - 1]! + sign.length, end: positions[next]! };
    }
  };
  // A date or a replacement alone does not establish a boundary. Only
  // explicitly separated references can be split inside the same text.
  const marks = /\[History name left out\]|atlas-record:[\w-]+/gi;
  let nextMark = -1;
  const goesOn = (start: number, from: number, known: boolean) => {
    if (bracketTail(from)) return true;
    if (bold(start, from)) return false;
    const end = laterName(from);
    if (nextMark < from) nextMark = at(marks, line, from)?.index ?? Infinity;
    if (nextMark < scope(from) && (end < 0 || nextMark < end) && !apart(from, nextMark)) {
      const gap = line.slice(from, nextMark);
      if (!(table && /\s\|\s/.test(gap)) && !separated(gap) && !DATED.test(gap) &&
          !(known && PREDICATE.test(gap) && READ_FILE.test(gap))) return true;
    }
    if (end < 0 || prose(from, end, known ? "record" : "cut")) return false;
    const between = line.slice(from, end);
    const day = between.search(DATED);
    if (day < 0) return !MARK.test(between);
    // A prefix attached to the second date will be cut along with it.
    return !separated(between.slice(0, day).replace(/[^\s,;+&]+$/, ""));
  };

  /** Something that looks like a file touches the closing sign at `end`, so the sign can be a part of one longer name. */
  const glued = (end: number) => {
    // "[a name](address)" is one link, so look behind its address.
    const from = line[end] === "]" && /[([]/.test(line[end + 1] ?? "") ? (pair.get(end + 1) ?? end) : end;
    if (bracketTail(from + 1)) return true;
    if (line[end] === ">" && line[end - 1] === "-" && HAS_END.test(line.slice(end + 1, end + LONGEST))) return true;
    const more = /^\S*/.exec(line.slice(from + 1, from + LONGEST))![0];
    return !LOCAL.test(more) && !DATED.test(more) && !MARK.test(more) && (HAS_END.test(more) || /[^/\s]\/[^/\s]|\.[A-Za-z][A-Za-z0-9]{1,5}(?![A-Za-z0-9])/.test(more));
  };
  /** A later word can be a file or another component of the same path. */
  const pathGoesOn = (start: number, from: number): boolean => {
    if (bracketTail(from)) return true;
    const boundary = scope(from), rest = line.slice(from, Math.min(boundary, from + LONGEST)), words = /\S+/g;
    if (bold(start, from) || /^[*_~]*\s+(?:->|→)/.test(rest)) return false;
    if (boundary < line.length && glued(boundary)) return true;
    for (let word = words.exec(rest); word; word = words.exec(rest)) {
      if ((table && word[0] === "|") || LOCAL.test(word[0]) || leavesProject(word[0]) || DATED.test(word[0]) || MARK.test(rest.slice(word.index, word.index + 90))) return false;
      if (bracketTail(from + word.index + word[0].length)) return true;
      const plain = word[0].replace(/^["'`“‘(\[*_~]+|[.,;:!?…"'`”’)\]*_~]+$/g, "");
      const file = FILE.test(plain) || (/[^/]\/./.test(plain) && !FOLDER_OVER.test(rest));
      if (file && !NO_FILE.test(plain) && !apart(from, from + word.index + word[0].indexOf(plain) + plain.length - 1)) return true;
    }
    return false;
  };
  /** Finds the sign around a reference, if it starts right behind one, and keeps what it holds for scope(). */
  const around = (start: number) => {
    const close = closing(start - 1);
    own = close ? { start, end: close.end } : { start: 0, end: 0 };
    return close && glued(close.end) ? { ...close, sure: false } : close;
  };

  /** The sign right before the reference closes in the next line, with more of a name before it. */
  const wrapped = (start: number) => {
    const sign = line[start - 1] ?? "", closer = PAIRS[sign] ?? (/["']/.test(sign) ? sign : "");
    if (/[`<]/.test(sign) || (sign === "(" && line[start - 2] === "]")) return true;
    const end = closer ? below.indexOf(closer) : -1;
    return end >= 0 && end < LONGEST && /\S\/\S|\.[A-Za-z][A-Za-z0-9]{0,5}$/.test(below.slice(0, end));
  };

  for (let found = starts.exec(line); found; found = starts.exec(line)) {
    const { path, parent, day, mark } = found.groups!;
    if (mark !== undefined) {
      const end = starts.lastIndex;
      // A replacement in an argument must cover the full path, even
      // when an attached component has no extension.
      if (/[=:]/.test(line[found.index - 1] ?? "") && !at(LOOSE, line, end)) return null;
      if (line[found.index - 1] === "/" && /[=:]/.test(line[firstComponent(found.index) - 1] ?? "")) return null;
      const close = around(found.index);
      if (close ? !close.sure : unclosed(found.index) || wrapped(found.index)) return null;
      const bounds = close && tight(found.index) ? { start: found.index, end: close.end } : enclosedTarget(found.index);
      if (bounds) {
        const form = tight(bounds.start), target = line.slice(bounds.start, bounds.end).trim();
        const alias = form === "wiki" && target.startsWith(mark + "|") && !MARK.test(target.slice(mark.length));
        if (!alias && target !== mark) {
          if (form !== "code" || !explicitList(target, true)) return null;
          starts.lastIndex = bounds.end;
          continue;
        }
      }
      if (mark.toLowerCase() === PATH_CUT ? pathGoesOn(found.index, end) : goesOn(found.index, end, mark.toLowerCase().startsWith(RECORD_REF))) return null;
      continue;
    }
    if (path === undefined && parent === undefined && day === undefined) {
      // A Markdown link. All of its address belongs together, also with brackets and spaces in it.
      const open = found.index + 1, close = around(open + 1);
      if (!close) continue;
      const address = addressOf(line, open + 1, close.end), url = line.slice(address.start, address.end);
      // The sender replaces the entire destination. Inspect the interior
      // before treating angle brackets or a quoted title as a boundary.
      if (MARK.test(url)) {
        if (!close.sure || !isMark(url)) return null;
        starts.lastIndex = address.end;
        continue;
      }
      const relative = relativePath(url);
      if (relative === "unclear") return null;
      const by = LOCAL.test(url) || relative === "outside" ? LOCAL_CUT : DATED.test(url) ? nameOf(url, url.search(DATED), record) : null;
      if (!close.sure && (by || (DATED.test(url) && nextEnd(close.end) < Infinity))) return null;
      if (!by) {
        // Do not resolve a suffix of a complete, already checked link again.
        checkedPath = address.end;
        continue;
      }
      put(address.start, address.end, by);
      continue;
    }

    if (path !== undefined || parent !== undefined) {
      let start = found.index, suffix = 0;
      if (parent !== undefined) {
        // Start at the first component, including folders before the first
        // parent step. Check a long run of parent steps only once.
        if (start < checkedPath) continue;
        const bounds = enclosedTarget(start);
        if (bounds && bounds.start >= done) start = bounds.start;
        else start = firstComponent(start);
        checkedPath = closing(start - 1)?.end ?? bare(start).end;
        const token = line.slice(start, checkedPath);
        const wrapper = /^(?:\*{1,3}|_{1,3}|~~)/.exec(token)?.[0];
        if (wrapper) {
          const plain = token.replace(/[.,;:!?]+$/, "");
          if (plain.endsWith(wrapper)) {
            suffix = wrapper.length + token.length - plain.length;
            start += wrapper.length;
          }
        }
        const candidate = line.slice(start, checkedPath - suffix);
        const relative = relativePath(candidate);
        if (relative === "unclear") return null;
        if (relative === "inside") {
          // Two bare words may be one path with a space in a folder name.
          const tail = /^[ \t]+([^\s`"'<>]+)/.exec(line.slice(checkedPath))?.[1];
          if (!suffix && tail && PARENT.test(tail) && !leavesProject(tail) && leavesProject(candidate + " " + tail)) return null;
          continue;
        }
      }
      const close = around(start), sign = line[start - 1] ?? "";
      if (close) {
        if (!close.sure || (!/[`<]/.test(sign) && SENTENCE.test(line.slice(start, close.end)))) return null;
        put(start, close.end, LOCAL_CUT);
        continue;
      }
      if (unclosed(start) || wrapped(start)) return null;
      let { end, spaced } = bare(start);
      end -= suffix;
      // "/Users/example/My files/a b.txt": take what still looks like a path.
      for (let more; !spaced && !/[.,;:!?]/.test(line[end - 1]!) && (more = at(MORE_PATH, line, end)) && !LOCAL.test(line.slice(end, end + more[0].length + 12)); ) ({ end, spaced } = bare(end + more[0].length));
      if (spaced || broken(end)) return null;
      while (/[.,;:!?]/.test(line[end - 1]!) && !line.endsWith("/..", end)) end--;
      if (pathGoesOn(start, end)) return null;
      put(start, end, LOCAL_CUT);
      continue;
    }

    // A dated name. What touches it from the left belongs to it, except for text such as "see:".
    let start = found.index;
    while (start > done && !/[\s`"'<>()[\]|“”‘’「」『』（）《》]/.test(line[start - 1]!)) start--;
    start += /^(?:.*[:=,;](?!\/))?(?:[*_~]+|[^\x00-\x7f]+$)?/.exec(line.slice(start, found.index))![0].length;
    const close = around(start);
    if (close) {
      const form = tight(start);
      const enclosed = line.slice(start, close.end);
      // A wiki label is display text. Leave it outside the target.
      const label = form === "wiki" ? enclosed.indexOf("|") : -1;
      const whole = label >= 0 && !HAS_END.test(enclosed.slice(label)) ? enclosed.slice(0, label) : enclosed;
      const spaces = /\s/.test(whole), first = spaces ? whole.slice(0, whole.search(/\s/)) : whole;
      const by = nameOf(whole, found.index - start, record);
      const known = by?.by.startsWith(RECORD_REF);
      if (form && by) {
        if (!close.sure) return null;
        // Resolve the entire name before considering a list. Omitting the
        // record must never expose a word between two apparent filenames.
        if (known || form !== "code" || !explicitList(whole, false)) {
          if (!known && spaces && !ENDS_WITH.test(whole)) return null;
          put(start, start + whole.length, by);
          continue;
        }
      } else {
        // Quotes and brackets can enclose prose or a list of references.
        const another = DATED.test(line.slice(starts.lastIndex, close.end));
        const one = !spaces || (ENDS_WITH.test(whole) && !another && !HAS_END.test(first) && !SENTENCE.test(whole));
        if (by && (known || one) && !LIST.test(whole)) {
          if (!close.sure) return null;
          put(start, close.end, by);
          continue;
        }
      }
    } else if (wrapped(start)) return null;
    const known = longest(line, start, found.index, scope(start), record);
    if (known && !LIST.test(line.slice(start, known.end))) {
      // Drop the page fragment just as for an unspaced record. It can
      // contain the heading, which can itself be private.
      const end = /[#?]/.test(line[known.end] ?? "") ? bare(known.end).end : known.end;
      if (broken(end) || unclosed(start) || close?.sure === false || goesOn(start, end, true)) return null;
      put(start, end, known.by);
      continue;
    }
    const { end, spaced } = bare(found.index), written = line.slice(start, end), by = nameOf(written, found.index - start, record);
    const unclear = spaced || broken(end) || unclosed(start) || close?.sure === false;
    if (by && !by.stem) {
      if (unclear || goesOn(start, end - by.keep.length, by.by !== NAME_CUT)) return null;
      put(start, end, by);
      continue;
    }
    // No ".md" yet. It is a run or a folder, or the first word of a name with spaces. A file in a dated folder is clear.
    const next = nextEnd(end);
    if ((unclear && next < Infinity) || (by && broken(end))) return null;
    if (bracketTail(end)) return null;
    const over = prose(end - (by?.keep.length ?? 0), next, "stem");
    if (over || laterName(end - (by?.keep.length ?? 0)) < 0 || /\/.*\.[a-z][a-z0-9]{0,5}[.,;:!?*]*$/i.test(line.slice(found.index, end))) {
      if (by) put(start, end, by);
      else starts.lastIndex = end;
      continue;
    }
    const to = bare(next).end, name = nameOf(line.slice(start, to), found.index - start, record);
    const near = !/[.,;:!?]$/.test(written) && at(MORE_NAME, line, end);
    // With a sentence in between, it can be one name or a name and then another file.
    if (!name || broken(to) || next > nextStop(Math.max(0, end - 1)) || !(near && end + near[0].length <= next) || goesOn(start, to - name.keep.length, false)) return null;
    put(start, to, name);
  }
  return { text: text + line.slice(done), cuts };
}

interface Replacement {
  by: string;
  /** What touched the name and stays, such as a full stop. */
  keep: string;
  /** A record without its ".md". */
  stem?: true;
}
/** The longest name from `start` that is a record of this copy, also with spaces or a sentence in it. */
function longest(line: string, start: number, day: number, until: number, record: ProjectionInput["record"]): { end: number; by: Replacement } | null {
  if (!OWN_FOLDER.test(line.slice(start, day))) return null;
  const part = line.slice(day, Math.min(until, day + LONGEST));
  let best: { end: number; by: Replacement } | null = null, firstEnd = 0;
  for (let md = at(ENDS, part, 0); md; md = at(ENDS, part, md.index + 1)) {
    // Leave an explicit second reference for the outer scan. Otherwise
    // another date can be part of this exact name.
    if (firstEnd) {
      const gap = part.slice(firstEnd, md.index), next = gap.search(DATED);
      if (next >= 0 && separated(gap.slice(0, next))) break;
    }
    const end = md.index + md[0].length;
    firstEnd ||= end;
    const written = part.slice(0, end);
    if (!/\s/.test(written)) continue;
    // Only an exact match can extend a record across spaces. Looking up a
    // prefix before '#' here would swallow the next record on the line.
    const id = record(plainName(written));
    if (id !== null) best = { end: day + end, by: { by: RECORD_REF + id, keep: "" } };
  }
  return best;
}
const LOCAL_CUT: Replacement = { by: PATH_CUT, keep: "" };
/** What replaces a reference whose date is at `day`. Null: it has no ".md" and is no record. */
function nameOf(whole: string, day: number, record: ProjectionInput["record"]): Replacement | null {
  const own = OWN_FOLDER.test(whole.slice(0, day)), name = whole.slice(day);
  const find = (written: string) => (own ? record(plainName(written)) : null);
  const keep = NAME_END.exec(name)?.[0] ?? "", exact = name.slice(0, name.length - keep.length);
  // The part of a page after "#" is never sent: it can have words of a title.
  const page = name.replace(/[#?].*$/, "");
  const suffix = name.slice(page.length);
  const another = /\s/.test(suffix) && (HAS_END.test(suffix) || DATED.test(suffix));
  const full = find(exact);
  if (full !== null) return { by: RECORD_REF + full, keep };
  // An earlier '#' can be part of a dated filename. Try the complete
  // target immediately before a final fragment before considering a prefix.
  const target = /^(.*(?:\.|%2e)md)\s*[#?][^\s]*$/i.exec(name)?.[1];
  const id = (target ? find(target) : null) ?? (HAS_END.test(page) && !another ? find(page) : null);
  if (id !== null) return { by: RECORD_REF + id, keep: "" };
  if (HAS_END.test(name)) return { by: NAME_CUT, keep };
  const stem = STEM.exec(name)?.[0], known = stem === undefined ? null : find(stem + ".md");
  if (known === null) return null;
  const rest = name.slice(stem!.length);
  return { by: RECORD_REF + known, keep: /^[#?]/.test(rest) ? "" : rest, stem: true };
}
function plainName(written: string): string {
  const name = written.replace(/\\(?=[^0-9a-z])/gi, "");
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
}

/** The address of a Markdown link, without "<", ">" and a title in quotes. A title in brackets looks like "run (copy)". */
function addressOf(line: string, from: number, to: number): { start: number; end: number } {
  const inner = line.slice(from, to), start = from + inner.length - inner.trimStart().length;
  let end = from + inner.trimEnd().length;
  const title = line[start] === "<" ? /\s(?:"[^"]*"|'[^']*'|\([^()]*\))$/ : /\s(?:"[^"]*"|'[^']*')$/;
  end -= title.exec(line.slice(start, end))?.[0].length ?? 0;
  end = start + line.slice(start, end).trimEnd().length;
  return line[start] === "<" && line[end - 1] === ">" ? { start: start + 1, end: end - 1 } : { start, end };
}

const isApostrophe = (line: string, i: number): boolean => /\p{L}/u.test(line[i - 1] ?? "") && /\p{L}/u.test(line[i + 1] ?? "");
/** The first place in a sorted list whose value is over `value`. */
function after(list: readonly number[], value: number): number {
  let low = 0, high = list.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (list[middle]! > value) high = middle;
    else low = middle + 1;
  }
  return low;
}

/** The brackets of a line, each with its other half, its quotes, the last bracket that closes nothing, and the last of each kind. One pass, so a long line stays fast. */
function signs(line: string): { pair: Map<number, number>; quotes: Map<string, number[]>; extra: number; last: Map<string, number>; inside: (i: number) => number } {
  const pair = new Map<number, number>(), quotes = new Map<string, number[]>(), open = new Map<string, number[]>(), last = new Map<string, number>();
  let extra = -1;
  for (let i = 0; i < line.length; i++) {
    let sign = line[i]!;
    if (sign === "\\" && /[^0-9a-z]/i.test(line[i + 1] ?? "a")) { i++; continue; }
    if (sign in PAIRS) {
      const close = PAIRS[sign]!;
      if (!open.has(close)) open.set(close, []);
      open.get(close)!.push(i);
    } else if (CLOSERS.includes(sign) && !(sign === "’" && isApostrophe(line, i))) {
      last.set(sign, i);
      const from = open.get(sign)?.pop();
      if (from !== undefined) pair.set(from, i).set(i, from);
      // "a)" and "2)" count things, and ":)" is a smile.
      else if (sign !== ")" || !/(?:(?:^|\s)\w{1,2}|[:;]-?)$/.test(line.slice(Math.max(0, i - 3), i))) extra = i;
    } else if (sign === "\"" || sign === "`" || (sign === "'" && !isApostrophe(line, i))) {
      const from = i;
      if (sign === "`") while (line[i + 1] === "`") { i++; sign += "`"; }
      if (!quotes.has(sign)) quotes.set(sign, []);
      quotes.get(sign)!.push(from);
    }
  }
  /** The end of the innermost bracket around each place, made when it is first needed. */
  let ends: Int32Array | undefined;
  const inside = (at: number): number => {
    if (!ends) {
      ends = new Int32Array(line.length + 1);
      const around = [line.length];
      for (let i = 0; i <= line.length; i++) {
        while (around.length > 1 && around.at(-1)! < i) around.pop();
        ends[i] = around.at(-1)!;
        const close = pair.get(i);
        if (close !== undefined && close > i && close <= around.at(-1)!) around.push(close);
      }
    }
    return ends[at] ?? line.length;
  };
  return { pair, quotes, extra, last, inside };
}

/** The Hub's own check. It refuses a text that projectText() would still change or hold. `secrets` are those of the Hub. */
export function isProjected(text: string, secrets: readonly string[]): boolean {
  const projected = projectText(text, { record: () => null, secrets });
  return typeof projected === "object" && projected.cuts === 0;
}

interface ContextChange {
  protocol: typeof HUB_PILOT;
  /** The registry ID of the workstream. It survives a folder move, a rename and a new Main. */
  projectId: string;
  /** The Hub's version that this replaces. Null only when the Hub has never seen the project. */
  base: ContextVersion | null;
  seq: number;
}
/** A complete copy. If a source cannot be projected, the laptop sends no snapshot but a ContextCheck with `held`. */
export interface ContextSnapshot extends ContextChange {
  kind: "snapshot";
  title: string;
  digest: string;
  items: ContextItem[];
  /** Lines between notes. */
  edges: { from: string; to: string }[];
  /** What the user decided on the laptop to leave out of this copy. The page always shows it. */
  leftOut: ContextOmission[];
}
/** The user turned the copy off. The Hub deletes the content and keeps only this marker. */
export interface ContextRevocation extends ContextChange {
  kind: "revoke";
}
export type ContextUpdate = ContextSnapshot | ContextRevocation;

export interface ContextHead {
  projectId: string;
  /** The machine that sent it. Only an operator may move a project to another one. */
  source: string;
  version: ContextVersion;
  /** Hub clock. When this version arrived. */
  receivedAt: number;
  /** Hub clock. When the laptop last showed that this is its newest version. A repeated update does not change it. */
  confirmedAt: number;
  /** Counts accepted updates and checks, so that each check is used once and in order. Times can be equal. */
  checks: number;
  /** Why the laptop's newer version is not here. Empty if nothing holds it back. */
  held: ContextOmission[];
}

export type ContextOutcome =
  | { outcome: "accepted" | "duplicate"; head: ContextHead }
  /** Read the head and the user's opt-out again before building a new update. Never only change `base`. */
  | { outcome: "stale"; head: ContextHead | null }
  | { outcome: "wrong-source" };

export const sameVersion = (a: ContextVersion | null, b: ContextVersion | null): boolean =>
  a === b || (a !== null && b !== null && a.seq === b.seq && a.digest === b.digest);

/**
 * The Hub's decision. Run it in the transaction that stores the head, after every text of the update is stored.
 * `allowed` is the laptop that the operator set. It must exist before the first update, also after the Hub was lost.
 */
export function acceptContext(who: PilotPrincipal, allowed: string | null, head: ContextHead | null, update: ContextUpdate, now: number): ContextOutcome {
  if (!maySend(who, allowed, head, update.projectId)) return { outcome: "wrong-source" };
  const version = { seq: update.seq, digest: update.kind === "revoke" ? REVOKED : update.digest };
  // A lost reply, or an old packet that arrives late. It says nothing about the laptop now.
  if (head && sameVersion(head.version, version)) return { outcome: "duplicate", head };
  if (!sameVersion(head?.version ?? null, update.base)) return { outcome: "stale", head };
  return { outcome: "accepted", head: { projectId: update.projectId, source: who.machine, version, receivedAt: now, confirmedAt: now, checks: (head?.checks ?? 0) + 1, held: [] } };
}

/** Also check this before storing a text. */
export function maySend(who: PilotPrincipal, allowed: string | null, head: ContextHead | null, projectId: string): who is Extract<PilotPrincipal, { kind: "source" }> {
  return mayPilot(who, "context:write", { projectId, sessionId: null, source: allowed }) && (!head || (head.projectId === projectId && head.source === allowed));
}

/** The laptop reads the head, then checks its own files, then sends this. */
export interface ContextCheck {
  protocol: typeof HUB_PILOT;
  projectId: string;
  version: ContextVersion;
  /** The head's `checks` that the laptop read before it looked at its files. */
  after: number;
  /** Empty: nothing changed. Otherwise a newer version exists, and this is why it cannot be sent. */
  held: ContextOmission[];
}

/** Null when the Hub holds another version or took another check first. Then the laptop reads the head and its files again. */
export function confirmContext(who: PilotPrincipal, allowed: string | null, head: ContextHead | null, check: ContextCheck, now: number): ContextHead | null {
  if (!head || !maySend(who, allowed, head, check.projectId)) return null;
  if (!sameVersion(head.version, check.version) || head.checks !== check.after) return null;
  const checks = head.checks + 1;
  return check.held.length ? { ...head, checks, held: check.held } : { ...head, checks, confirmedAt: now, held: [] };
}

export const CONTEXT_FRESH_MS = 120_000;
export type Freshness = "none" | "revoked" | "current" | "last-known";

/** "last-known" is still readable. Show `confirmedAt` and `held` with it, because the laptop can have newer edits. */
export function contextFreshness(head: ContextHead | null, now: number): Freshness {
  if (!head) return "none";
  if (head.version.digest === REVOKED) return "revoked";
  const age = now - head.confirmedAt;
  return head.held.length === 0 && age >= 0 && age <= CONTEXT_FRESH_MS ? "current" : "last-known";
}

// ---- Phone requests and the assistant ----------------------------------------------------------------------

/** What the phone sends. The phone makes `requestId` once and keeps it for every retry. */
export interface PhoneRequest {
  protocol: typeof HUB_PILOT;
  requestId: string;
  projectId: string;
  conversationId: string;
  text: string;
  /** The version on the screen when the user wrote this. */
  seen: ContextVersion | null;
}

export interface ConversationMessage {
  messageId: string;
  conversationId: string;
  from: "owner" | "assistant" | "system";
  text: string;
  /** Hub clock. */
  at: number;
  /** The request that this is, or that it answers. */
  requestId: string | null;
}

export interface AssistantSession {
  sessionId: string;
  projectId: string;
  conversationId: string;
  /** The user's message that started it. Opening a page never starts one. */
  openedBy: string;
  /** Fixed for the life of the session. */
  context: ContextVersion;
  /**
   * "idle": no turn was given, or the last one has certainly ended. "unknown": it may still run. Silence proves nothing.
   */
  turn: "idle" | "running" | "unknown";
  /**
   * "closing": the laptop is back. No turn and no submission starts, and what runs may end. It can go back to "open"
   * if the laptop leaves first. "sealed": the handback waits for the laptop. It never opens again.
   */
  state: "open" | "closing" | "sealed" | "handed-back";
}

const isLive = (session: AssistantSession): boolean => session.state === "open" || session.state === "closing";

/** Null when a request may start a session. `last` is the project's latest session, if it has one. */
export function sessionBlock(head: ContextHead | null, request: PhoneRequest, last: AssistantSession | null): "no-context" | "revoked" | "session-open" | null {
  if (!head || head.projectId !== request.projectId) return "no-context";
  if (head.version.digest === REVOKED) return "revoked";
  return last && isLive(last) ? "session-open" : null;
}

// ---- Remote jobs -------------------------------------------------------------------------------------------

/** Totals for the whole submission. Null means the cluster's default, and the page must say that. */
export interface ComputeResources {
  partition: string | null;
  account: string | null;
  qos: string | null;
  /** More than 1 for a job array. */
  jobs: number;
  nodes: number;
  cpus: number;
  gpus: number;
  memoryGb: number;
  minutes: number;
}

/** Exactly what may run, once. None of it changes after the task is prepared. */
export interface ComputeScope {
  taskId: string;
  sessionId: string;
  projectId: string;
  /** The user's request that this job serves. */
  requestId: string;
  /** An SSH alias of the Hub, never an address or a user name. */
  host: string;
  /** `path` is on `host`. The hash covers this file, not what it loads. */
  script: { path: string; sha256: string; args: string[] };
  resources: ComputeResources;
}

/**
 * Evidence that this one scope may run. The server makes it with grantFromUser() or grantFromPolicy() and keeps it.
 * An assistant cannot make one. Text from History, CURRENT.md or Notes is never a basis.
 */
export interface ComputeGrant {
  scope: ComputeScope;
  basis:
    /** The user saw this scope and allowed it. */
    | { kind: "user"; phoneId: string; approvalId: string }
    /** An existing rule of the user for Main, from a place that neither the copy nor an assistant can write. */
    | { kind: "policy"; policyId: string; sha256: string };
  /** Hub clock. */
  grantedAt: number;
}

/** What the phone sends when the user allows a job: the scope that was on the screen. */
export interface TaskApproval {
  protocol: typeof HUB_PILOT;
  approvalId: string;
  scope: ComputeScope;
}

/** Finds a rule that covers this exact scope. Null means ask the user and hold the job. No rule is built in. */
export interface ComputePolicy {
  permit(scope: ComputeScope): Promise<{ policyId: string; sha256: string } | null>;
}

export type TaskState = "prepared" | "submitting" | "uncertain" | "submitted" | "not-submitted" | "finished";

export interface TaskReceipt extends ComputeScope {
  protocol: typeof HUB_PILOT;
  /** Starts at 1 and grows by 1 with each change. */
  revision: number;
  state: TaskState;
  /** Null until the job is submitted. Then the stored grant, unchanged, so that it reaches Main. */
  grant: ComputeGrant | null;
  jobId: string | null;
  outcome: "succeeded" | "failed" | "cancelled" | null;
  /** Required for "not-submitted": how someone checked that no job exists, or why it was dropped. */
  note: string | null;
}

/** Give the job this name, so that a submission with a lost reply can be found on the host. */
export const jobName = (taskId: string): string => `atlas-${taskId}`;

/** A copy of its own, so that a later change of the task cannot change a grant or an approval. */
export const scopeOf = ({ taskId, sessionId, projectId, requestId, host, script, resources }: ComputeScope): ComputeScope =>
  structuredClone({ taskId, sessionId, projectId, requestId, host, script, resources });
const same = (a: unknown, b: unknown): boolean => canonical(a) === canonical(b);

/** `task` is the stored one. Null if the user saw another scope, or the job no longer waits. */
export function grantFromUser(who: PilotPrincipal, task: TaskReceipt, approval: TaskApproval, now: number): ComputeGrant | null {
  const { projectId, sessionId } = task;
  if (who.kind !== "owner" || !mayPilot(who, "task:approve", { projectId, sessionId, source: null })) return null;
  if (task.state !== "prepared" || !same(scopeOf(task), approval.scope)) return null;
  return { scope: scopeOf(task), basis: { kind: "user", phoneId: who.phoneId, approvalId: approval.approvalId }, grantedAt: now };
}

/** `match` is the answer of ComputePolicy for this stored task. Ask it again right before the submission. */
export function grantFromPolicy(task: TaskReceipt, match: { policyId: string; sha256: string } | null, now: number): ComputeGrant | null {
  if (!match || task.state !== "prepared") return null;
  return { scope: scopeOf(task), basis: { kind: "policy", policyId: match.policyId, sha256: match.sha256 }, grantedAt: now };
}

const NEXT: Record<TaskState, readonly TaskState[]> = {
  prepared: ["submitting", "not-submitted"],
  submitting: ["submitted", "uncertain", "not-submitted"],
  uncertain: ["submitted", "not-submitted"],
  submitted: ["finished"],
  "not-submitted": [],
  finished: [],
};

/** Stored records, all read in the transaction that saves the next one. Nothing here comes from the request body. */
export interface TaskRecords {
  session: AssistantSession;
  /** Every task of the session. */
  tasks: readonly TaskReceipt[];
  /** The user's requests in the session's conversation. */
  requests: readonly PhoneRequest[];
  /** The grant for the task that changes, if there is one. */
  grant: ComputeGrant | null;
}

/**
 * Store "submitting" before the SSH call starts. After a crash or a lost reply it becomes "uncertain", and no state
 * leads back to "submitting", so one task is submitted at most once. A retry is a new task.
 * "full": the session has MAX_TASKS. Its existing tasks can still change, so the handback always fits.
 */
export function advanceTask(who: PilotPrincipal, { session, tasks, requests, grant }: TaskRecords, next: TaskReceipt): Admission | "refused" | "full" {
  const { sessionId, projectId, conversationId } = session;
  if (!mayPilot(who, "task:write", { projectId, sessionId, source: null })) return "refused";
  if ([next, ...tasks].some((t) => t.sessionId !== sessionId || t.projectId !== projectId)) return "refused";
  const before = tasks.find((t) => t.taskId === next.taskId);
  if (before && same(before, next)) return "duplicate";
  if (!isLive(session) || (session.state === "closing" && (!before || next.state === "submitting"))) return "refused";
  if (!before) {
    const asked = requests.some((r) => r.requestId === next.requestId && r.projectId === projectId && r.conversationId === conversationId);
    if (!asked || next.revision !== 1 || next.state !== "prepared") return "refused";
    return tasks.length < MAX_TASKS ? "new" : "full";
  }
  if (next.revision !== before.revision + 1 || !NEXT[before.state].includes(next.state) || !same(scopeOf(before), scopeOf(next))) return "refused";
  if (before.jobId !== null && before.jobId !== next.jobId) return "refused";
  if (next.state !== "submitting") return same(before.grant, next.grant) ? "new" : "refused";
  return grant && same(grant.scope, scopeOf(before)) && same(grant, next.grant) ? "new" : "refused";
}

// ---- Handback, Hub to laptop -------------------------------------------------------------------------------

/** Something the assistant claims. Main checks it before anything enters History. */
export interface ReportedFinding {
  text: string;
  taskId: string | null;
  /** Where to look, for example a file on the host. */
  evidence: string[];
}

/** What the assistant writes. It can replace its draft until the session is sealed. */
export interface HandbackDraft {
  protocol: typeof HUB_PILOT;
  sessionId: string;
  summary: string;
  findings: ReportedFinding[];
  outstanding: string[];
}

/** Whether to store this draft. Tasks are never deleted, so a stored draft still fits when the session is sealed. */
export function mayDraft(who: PilotPrincipal, session: AssistantSession, tasks: readonly TaskReceipt[], draft: HandbackDraft): boolean {
  const { projectId, sessionId } = session;
  return mayPilot(who, "handback:write", { projectId, sessionId, source: null }) && isLive(session) && draft.sessionId === sessionId &&
    draft.findings.every((f) => f.taskId === null || tasks.some((t) => t.taskId === f.taskId));
}

/** One per session, so `sessionId` is its ID. The Hub builds it from stored tasks. Its content never changes after the session is sealed. */
export interface Handback {
  protocol: typeof HUB_PILOT;
  sessionId: string;
  projectId: string;
  conversationId: string;
  context: ContextVersion;
  summary: string;
  tasks: TaskReceipt[];
  findings: ReportedFinding[];
  outstanding: string[];
}

/**
 * The safe point. The Hub runs this, not an assistant, in one transaction that reads the tasks and the draft and
 * stores both results. It seals only if the complete handback passes the laptop's own parser.
 * "turn": the assistant's turn has not certainly ended. "submitting": first record each one as "uncertain". "invalid": nothing was sealed, so keep everything and show it.
 */
export function sealSession(session: AssistantSession, tasks: readonly TaskReceipt[], draft: HandbackDraft | null):
  | { sealed: AssistantSession; handback: Handback }
  | { blocked: "not-open" | "turn" | "submitting" | "invalid" } {
  if (!isLive(session)) return { blocked: "not-open" };
  if (session.turn !== "idle") return { blocked: "turn" };
  if (tasks.some((t) => t.state === "submitting")) return { blocked: "submitting" };
  if (draft && draft.sessionId !== session.sessionId) return { blocked: "invalid" };
  const { sessionId, projectId, conversationId, context } = session;
  const { summary, findings, outstanding } = draft ?? { summary: "The assistant left no summary.", findings: [], outstanding: [] };
  try {
    const handback = parseHandback({ protocol: HUB_PILOT, sessionId, projectId, conversationId, context, summary, tasks, findings, outstanding });
    return { sealed: { ...session, state: "sealed" }, handback };
  } catch {
    return { blocked: "invalid" };
  }
}

/** "conflict": the laptop holds another handback with this ID. Stop and show both. */
export type HandbackOutcome = "accepted" | "duplicate" | "conflict";

// ---- What each part implements. Each can sit behind any transport. --------------------------------------------
// The Hub makes each of these for one verified caller and checks that caller on every call.

/** Hub side of the copy. The laptop is the only caller that writes. */
export interface ContextReceiver {
  head(projectId: string): Promise<ContextHead | null>;
  /** Checks maySend() and isProjected(), then stores one text by its hash. Readers see it only after a commit names it. */
  putText(projectId: string, sha256: string, text: string): Promise<void>;
  /** All or nothing. Fails if a text is missing or a digest is wrong. Then the last complete version stays. */
  commit(update: ContextUpdate): Promise<ContextOutcome>;
  confirm(check: ContextCheck): Promise<ContextHead | null>;
}

/** What the phone page and the assistant read. */
export interface ContextReader {
  projects(): Promise<{ head: ContextHead; title: string }[]>;
  /** Null when that version is gone, also because the copy was revoked. */
  manifest(projectId: string, version: ContextVersion): Promise<ContextSnapshot | null>;
  text(projectId: string, version: ContextVersion, id: string): Promise<string | null>;
}

export interface RequestDesk {
  submit(request: PhoneRequest): Promise<Admission>;
  messages(projectId: string, conversationId: string): Promise<ConversationMessage[]>;
  /** "changed": the job is not the one on the screen, or no longer waits. Show it again. */
  approve(approval: TaskApproval): Promise<Admission | "changed">;
}

/** Hub side. `save` must be on disk before it resolves. */
export interface TaskLedger {
  save(receipt: TaskReceipt): Promise<Admission | "refused" | "full">;
  list(sessionId: string): Promise<TaskReceipt[]>;
  saveDraft(draft: HandbackDraft): Promise<"saved" | "refused">;
}

/** Laptop side. Stores the handback and one message to Main in the same transaction. */
export interface HandbackReceiver {
  receive(handback: Handback): Promise<HandbackOutcome>;
}

/** Laptop side. Today the laptop registry answers. A central registry can answer later with the same IDs. */
export interface ProjectDirectory {
  /** Every connected project. `shared` is false after the user's opt-out. */
  projects(): Promise<{ projectId: string; title: string; shared: boolean }[]>;
}

// ---- Same ID, same content ---------------------------------------------------------------------------------

/** Sorted keys, so equal content gives equal text on both machines. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (typeof value !== "object" || value === null) return JSON.stringify(value) ?? "null";
  const entries = Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
}

/** "duplicate": answer as the first time and do nothing. "conflict": refuse. */
export type Admission = "new" | "duplicate" | "conflict";

/** Compare what arrived with what is stored under the same ID. */
export function admit<T>(stored: T | null, incoming: T): Admission {
  return stored === null ? "new" : canonical(stored) === canonical(incoming) ? "duplicate" : "conflict";
}

// ---- Checks for everything that arrives from another machine or from the phone -----------------------------------

type Fields = Record<string, unknown>;
const MAX_TEXT_BYTES = 12 * 1024 * 1024;
const MAX_ITEMS = 10_000;
/** Together these keep every handback under the 1 MB that one request may have: 100 x 8,000 + 190,000 and its frame. */
export const MAX_TASKS = 100;
export const MAX_TASK_BYTES = 8_000;
export const MAX_DRAFT_BYTES = 190_000;
export const MAX_HANDBACK_BYTES = 1_000_000;
/** A task holds its scope twice, the second time in its grant. So a prepared task always has room for its later states. */
const MAX_SCOPE_BYTES = 2_600;
const MAX_NOTE_BYTES = 2_000;
const jsonBytes = (value: unknown): number => new TextEncoder().encode(JSON.stringify(value)).length;
const itemId = { history: /^record-[0-9a-f]{64}$/, current: /^current$/, note: /^note-[0-9a-f]{64}$/ };
const sha = /^[0-9a-f]{64}$/;
const hostAlias = /^[a-z0-9][a-z0-9-]{0,62}$/;

function need(ok: boolean, what: string): asserts ok {
  if (!ok) throw new TypeError(`Invalid ${what}`);
}
/** Unknown keys are refused, so a newer sender cannot lose a field without notice. */
function fields(value: unknown, keys: string, what: string): Fields {
  need(typeof value === "object" && value !== null && !Array.isArray(value), what);
  need(Object.keys(value).sort().join() === keys.split(" ").sort().join(), `${what} fields`);
  return value as Fields;
}
const isText = (v: unknown, max: number): v is string =>
  typeof v === "string" && v.trim() !== "" && v.length <= max && !/[\x00-\x08\x0b-\x1f\x7f]/.test(v);
const isId = (v: unknown): v is string => typeof v === "string" && uniqueId.test(v);
const isSha = (v: unknown): v is string => typeof v === "string" && sha.test(v);
const isCount = (v: unknown, min: number): v is number => Number.isSafeInteger(v) && (v as number) >= min;
function list<T>(value: unknown, max: number, what: string, read: (v: unknown) => T): T[] {
  need(Array.isArray(value) && value.length <= max, what);
  return Array.from(value, read);
}

function version(value: unknown): ContextVersion {
  const v = fields(value, "seq digest", "version");
  need(isCount(v.seq, 1) && (v.digest === REVOKED || isSha(v.digest)), "version");
  return { seq: v.seq, digest: v.digest as string };
}

function contextItem(value: unknown): ContextItem {
  const { kind, id, bytes, sha256, cuts, links, record } = fields(value, "kind id bytes sha256 cuts links record", "item");
  need(kind === "history" || kind === "current" || kind === "note", "item kind");
  need(typeof id === "string" && itemId[kind].test(id), "item ID");
  need(isCount(bytes, 0) && bytes <= MAX_TEXT_BYTES && isSha(sha256) && isCount(cuts, 0), "item");
  const named = list(links, MAX_ITEMS, "item links", (v) => {
    need(typeof v === "string" && itemId.history.test(v), "item link");
    return v;
  });
  need((record !== null) === (kind === "history"), "item record");
  if (record === null) return { kind, id, bytes, sha256, cuts, links: named, record };
  const { date, significance, superseded } = fields(record, "date significance superseded", "record");
  need(typeof date === "string" && /^\d{4}(-\d\d(-\d\d)?)?$/.test(date) && typeof superseded === "boolean", "record");
  need(significance === "major" || significance === "standard" || significance === "minor" || significance === "", "record");
  return { kind, id, bytes, sha256, cuts, links: named, record: { date, significance, superseded } };
}

function omissions(value: unknown): ContextOmission[] {
  const all = list(value, 20, "omissions", (v): ContextOmission => {
    const { kind, reason, count } = fields(v, "kind reason count", "omission");
    need(kind === "history" || kind === "current" || kind === "notes", "omission kind");
    need(reason === "too-large" || reason === "link" || reason === "not-text" || reason === "secret-like" || reason === "unclear-path", "omission reason");
    need(isCount(count, 1), "omission count");
    return { kind, reason, count };
  });
  need(new Set(all.map((o) => `${o.kind} ${o.reason}`)).size === all.length, "omissions");
  return all;
}

/**
 * `secrets` are the exact credentials of the machine that runs this, as for isProjected(). The title is stored with the
 * update and does not come as a text of its own, so it is checked here. Give an empty list only where there are none.
 * Does not check digests, because the page has no synchronous hash. The receiver
 * compares contextDigest() and textDigest().
 */
export function parseContextUpdate(value: unknown, secrets: readonly string[]): ContextUpdate {
  const snapshot = (value as Fields | null)?.kind === "snapshot";
  const u = fields(value, `protocol projectId base seq kind${snapshot ? " title digest items edges leftOut" : ""}`, "update");
  need(u.protocol === HUB_PILOT && (snapshot || u.kind === "revoke") && isId(u.projectId), "update");
  const base = u.base === null ? null : version(u.base);
  need(isCount(u.seq, 1) && u.seq === (base?.seq ?? 0) + 1, "update order");
  const change = { protocol: HUB_PILOT, projectId: u.projectId, base, seq: u.seq } as const;
  if (!snapshot) return { ...change, kind: "revoke" };
  need(isText(u.title, 200) && isProjected(u.title, secrets) && isSha(u.digest), "snapshot");
  const items = list(u.items, MAX_ITEMS, "items", contextItem);
  const ids = new Set(items.map((i) => i.id));
  need(ids.size === items.length && items.every((i) => i.links.every((l) => ids.has(l))), "item list");
  const edges = list(u.edges, MAX_ITEMS, "edges", (v) => {
    const { from, to } = fields(v, "from to", "edge");
    need([from, to].every((id) => typeof id === "string" && itemId.note.test(id) && ids.has(id)), "edge");
    return { from: from as string, to: to as string };
  });
  return { ...change, kind: "snapshot", title: u.title, digest: u.digest, items, edges, leftOut: omissions(u.leftOut) };
}

export function parseContextCheck(value: unknown): ContextCheck {
  const c = fields(value, "protocol projectId version after held", "check");
  need(c.protocol === HUB_PILOT && isId(c.projectId) && isCount(c.after, 1), "check");
  return { protocol: HUB_PILOT, projectId: c.projectId, version: version(c.version), after: c.after, held: omissions(c.held) };
}

export function parsePhoneRequest(value: unknown): PhoneRequest {
  const r = fields(value, "protocol requestId projectId conversationId text seen", "request");
  need(r.protocol === HUB_PILOT && isId(r.requestId) && isId(r.projectId) && isId(r.conversationId) && validText(r.text), "request");
  const { requestId, projectId, conversationId, text } = r as unknown as PhoneRequest;
  return { protocol: HUB_PILOT, requestId, projectId, conversationId, text, seen: r.seen === null ? null : version(r.seen) };
}

const SCOPE = "taskId sessionId projectId requestId host script resources";
const slurmName = (v: unknown): v is string | null => v === null || (typeof v === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(v));

function scope(value: Fields): ComputeScope {
  const { taskId, sessionId, projectId, requestId, host } = value;
  need(isId(taskId) && isId(sessionId) && isId(projectId) && isId(requestId), "scope");
  need(typeof host === "string" && hostAlias.test(host), "host");
  const s = fields(value.script, "path sha256 args", "script");
  need(isText(s.path, 1000) && isSha(s.sha256), "script");
  const args = list(s.args, 50, "script arguments", (v) => {
    need(typeof v === "string" && !/[\x00-\x1f\x7f]/.test(v), "script argument");
    return v;
  });
  const r = fields(value.resources, "partition account qos jobs nodes cpus gpus memoryGb minutes", "resources");
  const { partition, account, qos, jobs, nodes, cpus, gpus, memoryGb, minutes } = r;
  need(slurmName(partition) && slurmName(account) && slurmName(qos), "resources");
  need(isCount(jobs, 1) && isCount(nodes, 1) && isCount(cpus, 1) && isCount(gpus, 0) && isCount(memoryGb, 1) && isCount(minutes, 1), "resources");
  const result = {
    taskId, sessionId, projectId, requestId, host, script: { path: s.path, sha256: s.sha256, args },
    resources: { partition, account, qos, jobs, nodes, cpus, gpus, memoryGb, minutes },
  };
  need(jsonBytes(result) <= MAX_SCOPE_BYTES, "scope size");
  return result;
}

export function parseTaskApproval(value: unknown): TaskApproval {
  const a = fields(value, "protocol approvalId scope", "approval");
  need(a.protocol === HUB_PILOT && isId(a.approvalId), "approval");
  return { protocol: HUB_PILOT, approvalId: a.approvalId, scope: scope(fields(a.scope, SCOPE, "scope")) };
}

/** Checks the shape only. advanceTask() compares it with the grant that the server stored. */
function grantOf(value: unknown): ComputeGrant {
  const g = fields(value, "scope basis grantedAt", "grant");
  need(isCount(g.grantedAt, 0), "grant");
  const user = (g.basis as Fields | null)?.kind === "user";
  const b = fields(g.basis, user ? "kind phoneId approvalId" : "kind policyId sha256", "grant basis");
  const covered = scope(fields(g.scope, SCOPE, "scope"));
  if (user) {
    need(isId(b.phoneId) && isId(b.approvalId), "grant basis");
    return { scope: covered, basis: { kind: "user", phoneId: b.phoneId, approvalId: b.approvalId }, grantedAt: g.grantedAt };
  }
  need(b.kind === "policy" && typeof b.policyId === "string" && /^[a-z0-9][a-z0-9-]{0,62}$/.test(b.policyId) && isSha(b.sha256), "grant basis");
  return { scope: covered, basis: { kind: "policy", policyId: b.policyId, sha256: b.sha256 }, grantedAt: g.grantedAt };
}

export function parseTaskReceipt(value: unknown): TaskReceipt {
  const t = fields(value, `protocol revision state grant jobId outcome note ${SCOPE}`, "task");
  need(t.protocol === HUB_PILOT && isCount(t.revision, 1), "task");
  need(typeof t.state === "string" && Object.hasOwn(NEXT, t.state), "task state");
  const state = t.state as TaskState;
  const { jobId, outcome, note } = t;
  const mine = scope(t);
  const grant = t.grant === null ? null : grantOf(t.grant);
  need(grant === null || same(grant.scope, mine), "grant for this task");
  need(state === "not-submitted" || (grant !== null) === (state !== "prepared"), "grant for this state");
  need(jobId === null || (typeof jobId === "string" && /^[A-Za-z0-9_.+-]{1,64}$/.test(jobId)), "job ID");
  need((jobId !== null) === (state === "submitted" || state === "finished"), "job ID for this state");
  need(outcome === null || outcome === "succeeded" || outcome === "failed" || outcome === "cancelled", "task outcome");
  need((outcome !== null) === (state === "finished"), "task outcome for this state");
  need(note === null || (isText(note, MAX_NOTE_BYTES) && jsonBytes(note) <= MAX_NOTE_BYTES), "task note");
  need(note !== null || state !== "not-submitted", "task without a note");
  const task = { protocol: HUB_PILOT, ...mine, revision: t.revision, state, grant, jobId, outcome, note } as const;
  need(jsonBytes(task) <= MAX_TASK_BYTES, "task size");
  return task;
}

const REPORT = "summary findings outstanding";
function report(h: Fields): Pick<HandbackDraft, "summary" | "findings" | "outstanding"> {
  const { summary } = h;
  need(isText(summary, 20_000), "summary");
  const findings = list(h.findings, 500, "findings", (v): ReportedFinding => {
    const { text, taskId, evidence } = fields(v, "text taskId evidence", "finding");
    need(isText(text, 20_000) && (taskId === null || isId(taskId)), "finding");
    return { text, taskId, evidence: list(evidence, 50, "evidence", textItem) };
  });
  return { summary, findings, outstanding: list(h.outstanding, 500, "outstanding", textItem) };
}

export function parseHandbackDraft(value: unknown): HandbackDraft {
  const d = fields(value, `protocol sessionId ${REPORT}`, "draft");
  need(d.protocol === HUB_PILOT && isId(d.sessionId), "draft");
  const draft = { protocol: HUB_PILOT, sessionId: d.sessionId, ...report(d) } as const;
  need(jsonBytes(draft) <= MAX_DRAFT_BYTES, "draft size");
  return draft;
}

export function parseHandback(value: unknown): Handback {
  const h = fields(value, `protocol sessionId projectId conversationId context tasks ${REPORT}`, "handback");
  need(h.protocol === HUB_PILOT && isId(h.sessionId) && isId(h.projectId) && isId(h.conversationId), "handback");
  const { sessionId, projectId, conversationId } = h;
  const context = version(h.context);
  need(context.digest !== REVOKED, "handback context");
  const tasks = list(h.tasks, MAX_TASKS, "tasks", parseTaskReceipt);
  const ids = new Set(tasks.map((t) => t.taskId));
  need(ids.size === tasks.length && tasks.every((t) => t.sessionId === sessionId && t.projectId === projectId), "handback tasks");
  // Nobody may still be waiting for an SSH reply. Record it as uncertain first.
  need(tasks.every((t) => t.state !== "submitting"), "handback with a submission in progress");
  const { summary, findings, outstanding } = report(h);
  need(findings.every((f) => f.taskId === null || ids.has(f.taskId)), "finding for another task");
  const handback = { protocol: HUB_PILOT, sessionId, projectId, conversationId, context, summary, tasks, findings, outstanding } as const;
  need(jsonBytes(handback) <= MAX_HANDBACK_BYTES, "handback size");
  return handback;
}
function textItem(value: unknown): string {
  need(isText(value, 4000), "text");
  return value;
}
