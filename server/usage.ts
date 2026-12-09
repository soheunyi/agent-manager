// Subscription usage per provider. Codex: the rate_limits object in the newest rollout file.
// Claude: `claude -p "/usage"` (both windows), else the file the Claude status line script writes.
// Antigravity: `agy -p "/usage"`.
// Every reader fails open: an error becomes a note, never a throw.

import { execFile } from "node:child_process";
import fs from "node:fs";
import { STATUS_CODES } from "node:http";
import os from "node:os";
import path from "node:path";
import type { ProviderUsage, UsageWindow } from "../shared/types.ts";

export const USAGE_STALE_MS = 2 * 3600_000;
const TAIL_BYTES = 256 * 1024;
const MAX_FILES = 5;

export const CODEX_SESSIONS_DIR = path.join(os.homedir(), ".codex", "sessions");
export const CLAUDE_USAGE_FILE = path.join(os.homedir(), ".config", "agent-manager", "usage", "claude.json");

const CLAUDE_MISSING_NOTE =
  "no reading yet: the Claude status line writes it while a Claude Code session runs (npm run skill:install)";

// Bare "key" and "account" are useful inside an established auth diagnostic,
// but by themselves can refer to unrelated application data.
const CREDENTIAL = String.raw`(?:(?:(?:oauth2?|bearer|access|refresh|api) )*tokens?|sessions?|(?:api )?credentials?|(?:api|access) keys?|auth(?:entication|ori[sz]ation)?|(?:log|sign)[ -]?in)`;
const AUTH_SUBJECT = String.raw`(?:(?:your|the|a|an) )?(?:${CREDENTIAL}|subscriptions?|accounts?|keys?)`;
const AUXILIARY = String.raw`(?:is|are|was|were|has|have|had) (?:been )?`;
const FAILED_STATE = String.raw`(?:expired|invalid|missing|revoked|required|unavailable|failed|errors?|denied)`;
// Match a completed refresh diagnostic. A wrapped explanation may continue on
// the next line with a more informative sign-in instruction.
const REFRESH_FAILURE = String.raw`(?:could not|cannot|can't) be (?:renewed|refreshed)(?=[ \t]*(?:$|[.!?,;:·|"–—-]))`;
const FAILURE_PREDICATE = String.raw`(?:(?:${AUXILIARY})?(?:${FAILED_STATE}|already used)|${REFRESH_FAILURE})`;
const BAD_CREDENTIAL = String.raw`(?:invalid|missing|expired|no) ${CREDENTIAL}`;
const STATE_ALTERNATIVES = String.raw`(?: or ${FAILED_STATE})*`;
const CREDENTIAL_FAILURE = new RegExp(String.raw`^(?:${AUTH_SUBJECT} (?:${FAILURE_PREDICATE}|(?:${AUXILIARY})?used)${STATE_ALTERNATIVES}(?: on another device)?|${BAD_CREDENTIAL})$`, "i");

/** Sign-in signals shared by usage commands and pane diagnostics. */
const SIGN_IN_PHRASE = /not (?:logged|signed) in|please (?:log|sign) ?in(?: again)?|(?:log|sign) ?in (?:again|required|expired)|run \S*\/login|unauthori[sz]ed|\b401\b(?=[^\n]{0,40}(?:unauthori|auth|token))/i;
export const AUTH_PATTERN = new RegExp(
  String.raw`${SIGN_IN_PHRASE.source}|\b(?:${CREDENTIAL} ${FAILURE_PREDICATE}|${BAD_CREDENTIAL}|subscriptions? (?:${AUXILIARY})?expired)\b`,
  "i",
);

/** Valid time units for expiry warnings, so a wrapped next-line failure ("in 3\nNot logged in") is never consumed. */
const EXPIRY_TIME_UNIT = String.raw`(?:seconds?|secs?|minutes?|mins?|hours?|hrs?|days?|weeks?|wks?|months?|mos?|years?|yrs?|moments?)\b`;
const MONTH_NAME = String.raw`(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)`;
const WEEKDAY = String.raw`(?:mon(?:day)?|tue(?:s(?:day)?)?|wed(?:nesday)?|thu(?:r(?:s(?:day)?)?)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)`;
const EXPIRY_DATE = String.raw`(?:(?:${WEEKDAY},?[ \t]+)?(?:${MONTH_NAME}|\d{1,4}[-/]\d{1,2}(?:[-/]\d{2,4})?)|${WEEKDAY})\b`;

const EXPIRY_DURATION = String.raw`(?:\d+[ \t]*[smhdwy]\b|\d+\s*${EXPIRY_TIME_UNIT}|(?:(?:an?|one|two|three|four|five|six|seven|eight|nine|ten)\s+(?:few\s+)?|few\s+|the\s+)?${EXPIRY_TIME_UNIT})`;
const DURATION_SEPARATOR = String.raw`(?:[ \t]*,\s*(?:and\s+)?|\s+(?:and\s+)?)`;
const CALENDAR_DATE = String.raw`${EXPIRY_DATE}(?:[ \t]+\d{1,2}\b)?(?:,?[ \t]+\d{4}\b)?`;
const ZONE = String.raw`(?:(?:UTC|GMT)(?:[+-]\d{1,2}(?::?\d{2})?)?|[+-]\d{2}:?\d{2}|[ECMP][DS]T|CET|CEST|BST|IST|JST|KST|AEST|AEDT|Z)\b`;
const CLOCK_TIME = String.raw`(?:\d{1,2}(?::\d{2})?(?:[ \t]*(?:am|pm))?|noon|midnight)\b(?:[ \t]+${ZONE})?`;

const EXPIRY_DAY = String.raw`(?:(?:tomorrow|today|tonight)\b|on\s+${CALENDAR_DATE})`;

/** Each part must be a time expression, so wrapping never eats a following sign-in failure. */
const EXPIRY_WHEN = String.raw`(?:(?:in|within)\s+(?:about\s+|less\s+than\s+|the\s+next\s+)?${EXPIRY_DURATION}(?:${DURATION_SEPARATOR}${EXPIRY_DURATION})*|(?:soon|shortly)\b|${EXPIRY_DAY}(?:\s+at\s+${CLOCK_TIME})?|at\s+${CLOCK_TIME})(?:[ \t]*\(${CALENDAR_DATE}(?:[ \t]+(?:at[ \t]+)?${CLOCK_TIME})?\))?`;

/** A terminal can wrap between words of the explicit "run /login to renew" instruction. */
const HINT_SPACE = String.raw`(?:[ \t]+|[ \t]*\r?\n[ \t]*)`;
const LOGIN_ARG = "(?:`/login`|\\S*/login\\b)";
const LOGIN_CMD = String.raw`(?:please${HINT_SPACE})?run${HINT_SPACE}${LOGIN_ARG}`;
const TO_RENEW = String.raw`${HINT_SPACE}to${HINT_SPACE}renew\b`;
const CMD_END = String.raw`(?=[ \t]*(?:$|[\r\n.,;!?)"'\]│|]|\\n))`;

/** A command on the next line belongs to the warning only with a connector or explicit renewal wording. */
const HINT_CONNECTOR = String.raw`(?:[ \t]+|[ \t]*\.[ \t]*|${HINT_SPACE}?[·|,;:–—-]${HINT_SPACE}?)`;
const PAREN_HINT = String.raw`\([ \t]*${LOGIN_CMD}(?:${TO_RENEW})?[ \t]*\)`;
const EXPIRY_RENEW = String.raw`(?:${HINT_CONNECTOR}(?:${LOGIN_CMD}(?:${TO_RENEW}|${CMD_END})|${PAREN_HINT})|(?:[ \t]*\.)?[ \t]*\r?\n[ \t]*${LOGIN_CMD}${TO_RENEW})`;

/**
 * A banner that says the login still works but ends soon, e.g. "Your login expires in 3 days · run /login to renew",
 * "is expiring in 3 days", "expires tomorrow", "is about to expire". It is a renew notice, not a sign-in failure.
 * The match includes the renew hint, also when a pane wrapped it onto the next line. Past tense ("expired") is not
 * matched, so a real failure still blocks. Global: use it with replace, not test.
 */
export const EXPIRY_WARNING_PATTERN = new RegExp(
  String.raw`(?:[⚠!]\uFE0F?\s*)?(?:\byour\s+)?(?:(?:claude|oauth|api)\s+)?\b(?:login|log-in|session|token|credentials?|subscription|authentication|auth)\s+(?:(?:is|are|will)\s+)?(?:about\s+to\s+expire\b|(?:expires?|expiring)\b(?:\s+(?:${EXPIRY_WHEN}))?)${EXPIRY_RENEW}?[.,;]?`,
  "gi",
);

const LINE_EDGE_BORDER_LEFT = /^([ \t]*)[│|┃║]+/gm;
const LINE_EDGE_BORDER_RIGHT = /[│|┃║]+([ \t]*)$/gm;

/**
 * Replaces outer box-drawing borders (`│`, `|`, `┃`, `║`) at line edges with equal-length spaces so
 * `EXPIRY_WARNING_PATTERN` matches wrapped banners inside TUI boxes at exact 1-to-1 character indices
 * without altering non-matching lines.
 */
function blankBoxBorders(text: string): string {
  if (!/[│|┃║]/.test(text)) return text;
  return text
    .replace(LINE_EDGE_BORDER_LEFT, (m) => " ".repeat(m.length))
    .replace(LINE_EDGE_BORDER_RIGHT, (m) => " ".repeat(m.length));
}

function stripWarningsInText(text: string): string {
  const norm = blankBoxBorders(text);
  EXPIRY_WARNING_PATTERN.lastIndex = 0;
  let out = "";
  let last = 0;
  let matched = false;
  for (let m = EXPIRY_WARNING_PATTERN.exec(norm); m !== null; m = EXPIRY_WARNING_PATTERN.exec(norm)) {
    matched = true;
    out += text.slice(last, m.index) + (m[0].includes("\n") ? "\n" : " ");
    last = m.index + m[0].length;
  }
  return matched ? out + text.slice(last) : text;
}

const LEADING_CHROME = /^[\s│|┃║●⎿⏺•*\-–—✗✘✖×!⚠️]+/u;
const TRAILING_CHROME = /[\s│|┃║]+$/;
const TRAILING_JSON_CHROME = /[\s│|┃║.,;]+$/;
const CLI_LABEL = String.raw`(?:(?:(?:api|auth(?:entication)?|oauth|login|session|cli|http|request|server|claude|codex|agy|antigravity)\s+)?(?:error|err|fatal|warning|warn|failed|failure)|claude|codex|agy|antigravity|http|status)`;
const LABEL_BOUNDARY = String.raw`(?:^|[.!?:;]\s+)`;
const CLI_LABEL_SEPARATOR = new RegExp(String.raw`${LABEL_BOUNDARY}${CLI_LABEL}(?:\s*[:=–—-]\s*|\s+(?=\d{3}\b))`, "i");
// A label can stand alone or introduce an HTTP status. Without a label,
// require a status. Capture its unparenthesized or parenthesized reason.
const FRAME_START = String.raw`(?:${CLI_LABEL}(?:\s*[:=–—-]\s*|\s+)|(?=\d{3}\b))`;
const FRAME_STATUS = String.raw`(\d{3})\b(?:[ \t]+(\(?[A-Za-z]+(?:[ '\-][A-Za-z]+)*\)?))?\s*[:=–—-]?\s*`;
const FRAMED_JSON_PREFIX = new RegExp(String.raw`${LABEL_BOUNDARY}${FRAME_START}(?:${FRAME_STATUS})?$`, "i");

function jsonFrameAt(prefix: string): number | null {
  const frame = FRAMED_JSON_PREFIX.exec(prefix);
  if (!frame) return null;
  const [, code, rawReason] = frame;
  if (code && rawReason) {
    const reason = rawReason.trim().replace(/^\((.*)\)$/, "$1").toLowerCase();
    if (reason !== STATUS_CODES[code]?.toLowerCase() && !(code === "401" && reason === "unauthorised")) return null;
  }
  return frame.index;
}

const FRAMED_JSON_START = /^\{\s*"(?:type|error|message|detail|status|code)"\s*:/i;

interface OutputRecord {
  stripped: string;
  leaves: string[];
  jsonPrefix?: string;
}

function tryStripJson(raw: string): OutputRecord | null {
  const leaves: string[] = [];
  let changed = false;
  try {
    const value = JSON.parse(raw, (_key, value: unknown) => {
      if (typeof value !== "string") return value;
      const stripped = stripWarningsInText(value);
      leaves.push(stripped);
      if (stripped !== value) changed = true;
      return stripped;
    });
    if (isObj(value) && isObj(value.error) && typeof value.error.message === "string") {
      // A machine-readable error type may also match the auth pattern.
      leaves.unshift(value.error.message);
    }
    return { stripped: changed ? JSON.stringify(value) : raw, leaves };
  } catch {
    return null;
  }
}

/**
 * Decodes standalone or prefixed JSON (e.g. `Warning: {"message":"..."}`) before stripping expiry warnings,
 * so escaped `\n` inside multiline renewal warnings is stripped rather than leaving a bare renew command behind.
 */
function tryStripFramedJson(raw: string, pane = false): OutputRecord | null {
  const trailingMatch = TRAILING_JSON_CHROME.exec(raw);
  const end = trailingMatch ? trailingMatch.index : raw.length;
  if (end < 2) return null;
  const close = raw[end - 1];
  if (close !== "}" && close !== "]") return null;
  const open = close === "}" ? "{" : "[";

  let attempts = 0;
  for (let pos = raw.indexOf(open); pos >= 0 && pos < end && attempts < 16; pos = raw.indexOf(open, pos + 1)) {
    const prefix = raw.slice(0, pos);
    if (prefix.includes("\n")) break;
    attempts++;
    const payload = raw.slice(pos, end);
    const cleanPrefix = prefix.replace(LEADING_CHROME, "");
    let j = tryStripJson(payload);
    if (!j && pane && payload.includes("\n") && validPaneFrame(cleanPrefix)) {
      // A terminal wrap may even split a JSON string or a token. Rejoin only
      // a single framed record, never text across a prompt or fenced block.
      j = tryStripJson(payload.replace(/\r?\n/g, ""));
    }
    if (!j) continue;
    if (cleanPrefix && jsonFrameAt(cleanPrefix) === null && j.stripped === payload) return null;
    const before = stripWarningsInText(prefix);
    const after = raw.slice(end); // trailing punctuation and box borders
    return { stripped: before + j.stripped + after, leaves: [...j.leaves, before], jsonPrefix: open === "{" ? cleanPrefix : "" };
  }
  return null;
}

// Usage commands can put a JSON document between an error header and stderr.
// Match brackets outside JSON strings to keep a pretty-printed record together.
function* usageOutputRecords(text: string, pane: boolean): Generator<string | OutputRecord> {
  let pending: string[] = [];
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (const line of text.split("\n")) {
    const open = line.search(/[\[{]/);
    const prefix = open < 0 ? "" : line.slice(0, open).replace(LEADING_CHROME, "");
    const frame = prefix ? jsonFrameAt(prefix) : null;
    // A labeled document starts a new record even when the captured output
    // began halfway through a different document or a bracketed log line.
    if (pending.length && frame === 0) {
      for (const raw of pending) yield tryStripFramedJson(raw) ?? raw;
      pending = [];
      depth = 0;
      inString = false;
      escaped = false;
    }
    if (!pending.length && (open < 0 || (prefix && frame === null))) {
      yield open < 0 ? line : tryStripFramedJson(line) ?? line;
      continue;
    }
    pending.push(line);
    for (const ch of line) {
      if (escaped) escaped = false;
      else if (inString && ch === "\\") escaped = true;
      else if (ch === '"') inString = !inString;
      else if (!inString && (ch === "{" || ch === "[")) depth++;
      else if (!inString && (ch === "}" || ch === "]")) depth--;
    }
    if (depth > 0) continue;
    const json = tryStripFramedJson(pending.join("\n"), pane);
    if (json) {
      yield json;
    } else {
      for (const raw of pending) yield tryStripFramedJson(raw) ?? raw;
    }
    pending = [];
    depth = 0;
    inString = false;
    escaped = false;
  }
  for (const raw of pending) yield tryStripFramedJson(raw) ?? raw;
}

// Plain runs must stay together while stripping terminal-wrapped hints. JSON
// strings must be decoded before the same operation so escaped newlines work.
function* cleanedOutput(text: string, pane = false): Generator<OutputRecord> {
  const plain = (value: string): OutputRecord => ({ stripped: stripWarningsInText(value), leaves: [] });
  if (!text.includes("{") && !text.includes("[")) {
    yield plain(text);
    return;
  }
  let lines: string[] = [];
  for (const record of usageOutputRecords(text, pane)) {
    if (typeof record === "string") {
      lines.push(record);
      continue;
    }
    if (lines.length) yield plain(lines.join("\n"));
    lines = [];
    yield record;
  }
  if (lines.length) yield plain(lines.join("\n"));
}

export function stripExpiryWarnings(text: string): string {
  return Array.from(cleanedOutput(text), (record) => record.stripped).join("\n");
}

/** True when `line` holds an expiry warning that the login still works. */
export function isExpiryWarning(line: string): boolean {
  return stripExpiryWarnings(line) !== line;
}

/** True when `line` says the user must sign in again now. An expiry warning on the same line does not hide it. */
export function isAuthErrorLine(line: string): boolean {
  return AUTH_PATTERN.test(stripExpiryWarnings(line));
}

/** At most 120 chars of `line`, starting just before the sign-in match so a long (JSON) line still shows the failure. */
export function reasonSlice(line: string): string {
  if (line.length <= 120) return line;
  const at = AUTH_PATTERN.exec(line)?.index ?? 0;
  return line.slice(Math.max(0, at - 30)).slice(0, 120).trim();
}

function matchAuthInPlain(text: string): string | null {
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line && AUTH_PATTERN.test(line)) return reasonSlice(line);
  }
  return null;
}

function matchAuthInRecord(record: OutputRecord): string | null {
  for (const leaf of record.leaves) {
    const hit = matchAuthInPlain(leaf);
    if (hit) return hit;
  }
  return matchAuthInPlain(record.stripped);
}

/** A dedicated usage command can report its error as plain output or JSON. */
export function authErrorOf(provider: string, text: string): string | null {
  for (const record of cleanedOutput(text)) {
    const hit = matchAuthInRecord(record);
    if (hit) return `${provider}: ${hit}`;
  }
  return null;
}

function validPaneFrame(prefix: string): boolean {
  const frame = jsonFrameAt(prefix);
  return frame !== null && (frame === 0 || hasDiagnosticClauses(prefix.slice(0, frame)));
}

function classifyFramedJsonError(content: string): "auth" | "non-auth" | "not-framed" {
  const brace = content.indexOf("{");
  if (brace <= 0) return "not-framed";
  const prefix = content.slice(0, brace);
  if (!validPaneFrame(prefix)) return "not-framed";
  const rawJson = content.slice(brace).replace(TRAILING_JSON_CHROME, "");
  const j = tryStripJson(rawJson);
  if (j) {
    if (matchAuthInRecord(j) !== null) return "auth";
    if (AUTH_PATTERN.test(`${prefix}${j.stripped}`)) return "auth";
    return "non-auth";
  }
  // Keep a long JSON API error line when the terminal wrapped before its closing brace.
  if (FRAMED_JSON_START.test(rawJson) && rawJson.split("{").length > rawJson.split("}").length) {
    return AUTH_PATTERN.test(content) ? "auth" : "non-auth";
  }
  return "not-framed";
}

// A pane has no author or output-channel metadata. Recognize complete diagnostic
// clauses here; a word such as "token" in arbitrary surrounding prose is insufficient.
const SIGN_IN_INSTRUCTION =
  /^(?:(?:please|try|you must|you need to|you have to) )?(?:(?:(?:log|sign) out and )?(?:log|sign) ?in(?: again)?|run (?:`\/login`|\/login))(?: to (?:continue|proceed|renew|authenticate)| so (?:that )?you can (?:continue|proceed|retry))?$/i;
const TOKEN_ACTION = /^(?:obtain|renew|refresh|generate|request) (?:a |an |the |your )?(?:new |existing )?(?:access |refresh )?(?:token|credentials|api key)$/i;
const QUOTED_DIAGNOSTIC = /^"([^"]+)"[.!?]*$/;

function isDiagnosticClause(raw: string, labeled: boolean): boolean {
  let clause = raw.trim();
  if (labeled) clause = clause.replace(QUOTED_DIAGNOSTIC, "$1").trim();
  clause = clause.replace(/[.!?]+$/, "");
  // HTTP status and reason can share a clause, e.g. "401 (Unauthorized)".
  if (/^401\b/.test(clause)) clause = clause.slice(3).trim().replace(/^\((unauthori[sz]ed)\)$/i, "$1");
  if (!clause) return true;
  if (CREDENTIAL_FAILURE.test(clause) || SIGN_IN_INSTRUCTION.test(clause)) return true;
  if (/^please /i.test(clause)) return clause.slice(7).split(/\s+or\s+/i).every((action) => TOKEN_ACTION.test(action));
  return /^(?:you are )?not (?:logged|signed) in$/i.test(clause) ||
    /^(?:invalid|missing|expired|no) (?:api )?(?:key|signature)$/i.test(clause) ||
    /^unauthori[sz]ed(?: (?:access|token|request))?$/i.test(clause) ||
    /^(?:failed|unable) to (?:authenticate|(?:refresh|renew|verify) (?:your |the )?(?:access |refresh )?(?:token|credentials))$/i.test(clause) ||
    /^(?:you have been signed out(?: due to inactivity)?|we could not verify your credentials|(?:cannot|could not|can't) be refreshed|bad signature|sorry|used)$/i.test(clause);
}

function hasDiagnosticClauses(content: string): boolean {
  return content.split(CLI_LABEL_SEPARATOR).every((section, i) => {
    const labeled = i > 0;
    const body = labeled ? section.replace(QUOTED_DIAGNOSTIC, "$1") : section;
    const clauses = body.split(/(?:[·|;:–—]|\s-\s|,\s*(?:(?:and|because)\s+)?|(?:[!?]|(?<!\.)\.)\s+|\s+because\s+)/i);
    return clauses.every((clause) => isDiagnosticClause(clause, labeled));
  });
}

/** Mixed terminal output: require CLI framing for JSON and complete diagnostic clauses for plain text. */
export function isCliAuthLine(line: string): boolean {
  const content = line.trim().replace(LEADING_CHROME, "").replace(TRAILING_CHROME, "");
  const framed = classifyFramedJsonError(content);
  if (framed !== "not-framed") return framed === "auth";
  return AUTH_PATTERN.test(content) && hasDiagnosticClauses(content);
}

// Keep decoded JSON records intact. Plain runs can span renewal banners, and
// the last diagnostic in a contiguous run is the one to show.
export function lastPaneAuthError(text: string): string | null {
  let reason: string | null = null;
  for (const record of cleanedOutput(text, true)) {
    if (record.jsonPrefix !== undefined) {
      if (!validPaneFrame(record.jsonPrefix)) continue;
      const hit = matchAuthInRecord(record);
      if (hit) reason = record.stripped.includes("\n") ? hit : reasonSlice(record.stripped.trim());
      continue;
    }
    for (const raw of record.stripped.split("\n")) {
      if (isCliAuthLine(raw)) reason = reasonSlice(raw.trim());
    }
  }
  return reason;
}

/** 100 minus the highest usedPercent of a window that has not reset yet; null when there are no windows. */
export function headroomOf(windows: UsageWindow[], now: number): number | null {
  if (windows.length === 0) return null;
  const live = windows.filter((w) => w.resetsAt === null || w.resetsAt >= now);
  if (live.length === 0) return 100;
  return 100 - Math.max(...live.map((w) => w.usedPercent));
}

function build(
  provider: ProviderUsage["provider"],
  plan: string | null,
  windows: UsageWindow[],
  updatedAt: number | null,
  now: number,
  note: string | null,
  authError: string | null = null,
): ProviderUsage {
  const stale = updatedAt !== null && now - updatedAt > USAGE_STALE_MS;
  const headroom = updatedAt === null || stale ? null : headroomOf(windows, now);
  return { provider, plan, windows, updatedAt, stale, headroom, note: note ?? (stale ? "reading is older than 2 hours" : null), authError };
}

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

// ---------- Codex ----------

interface CodexReading {
  plan: string | null;
  windows: UsageWindow[];
  at: number | null;
}
const codexCache = new Map<string, CodexReading | null>();

function sortedNames(dir: string, pattern: RegExp): string[] {
  try {
    return fs
      .readdirSync(dir)
      .filter((n) => pattern.test(n))
      .sort()
      .reverse();
  } catch {
    return [];
  }
}

/** Newest .jsonl files (by mtime) across all YYYY/MM/DD day folders. */
function newestRollouts(dir: string): { file: string; mtime: number }[] {
  const files: { file: string; mtime: number }[] = [];
  for (const y of sortedNames(dir, /^\d{4}$/)) {
    for (const m of sortedNames(path.join(dir, y), /^\d{2}$/)) {
      for (const d of sortedNames(path.join(dir, y, m), /^\d{2}$/)) {
        const day = path.join(dir, y, m, d);
        for (const n of sortedNames(day, /\.jsonl$/)) {
          const file = path.join(day, n);
          try {
            files.push({ file, mtime: fs.statSync(file).mtimeMs });
          } catch {
            // file vanished
          }
        }
      }
    }
  }
  return files.sort((a, b) => b.mtime - a.mtime).slice(0, MAX_FILES);
}

function readTail(file: string): string {
  const fd = fs.openSync(file, "r");
  try {
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - TAIL_BYTES);
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    const text = buf.toString("utf8");
    return start > 0 ? text.slice(text.indexOf("\n") + 1) : text;
  } finally {
    fs.closeSync(fd);
  }
}

function codexWindow(name: string, v: unknown): UsageWindow | null {
  if (!isObj(v)) return null;
  const used = num(v.used_percent);
  if (used === null) return null;
  const reset = num(v.resets_at);
  return { name, usedPercent: used, resetsAt: reset === null ? null : reset * 1000, windowMinutes: num(v.window_minutes) };
}

function parseCodexFile(file: string, mtime: number): CodexReading | null {
  const lines = readTail(file).split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (!line.includes('"rate_limits"')) continue;
    try {
      const ev: unknown = JSON.parse(line);
      const payload = isObj(ev) ? ev.payload : null;
      const rl = isObj(payload) ? payload.rate_limits : null;
      if (!isObj(rl)) continue;
      const windows = [codexWindow("primary", rl.primary), codexWindow("secondary", rl.secondary)].filter((w): w is UsageWindow => w !== null);
      const ts = isObj(ev) && typeof ev.timestamp === "string" ? Date.parse(ev.timestamp) : NaN;
      return { plan: typeof rl.plan_type === "string" ? rl.plan_type : null, windows, at: Number.isFinite(ts) ? ts : mtime };
    } catch {
      // partial or malformed line: try the previous one
    }
  }
  return null;
}

export function readCodexUsage(dir: string = CODEX_SESSIONS_DIR, now: number = Date.now()): ProviderUsage {
  try {
    const files = newestRollouts(dir);
    if (files.length === 0) return build("codex", null, [], null, now, `no Codex session files in ${dir}`);
    for (const { file, mtime } of files) {
      const key = `${file}@${mtime}`;
      let r = codexCache.get(key);
      if (r === undefined) {
        r = parseCodexFile(file, mtime);
        codexCache.set(key, r);
        if (codexCache.size > 50) codexCache.delete(codexCache.keys().next().value!);
      }
      if (r) return build("codex", r.plan, r.windows, r.at, now, r.windows.length === 0 ? "Codex reported no rate-limit window" : null);
    }
    return build("codex", null, [], null, now, "no rate_limits in the newest Codex session files");
  } catch (err) {
    return build("codex", null, [], null, now, `Codex usage unreadable: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// ---------- Claude ----------

export function readClaudeUsage(file: string = CLAUDE_USAGE_FILE, now: number = Date.now()): ProviderUsage {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    const missing = (err as NodeJS.ErrnoException).code === "ENOENT";
    return build("claude", null, [], null, now, missing ? CLAUDE_MISSING_NOTE : `Claude usage unreadable: ${err instanceof Error ? err.message : String(err)}`);
  }
  try {
    const data: unknown = JSON.parse(text);
    if (!isObj(data)) throw new Error("not a JSON object");
    const rl = isObj(data.rate_limits) ? data.rate_limits : {};
    const windows: UsageWindow[] = [];
    for (const [name, minutes] of [["five_hour", 300], ["seven_day", 10080]] as const) {
      const w = rl[name];
      if (!isObj(w)) continue;
      const used = num(w.used_percentage);
      if (used === null) continue;
      const reset = num(w.resets_at);
      windows.push({ name, usedPercent: used, resetsAt: reset === null ? null : reset * 1000, windowMinutes: minutes });
    }
    const at = num(data.updatedAt);
    return build("claude", null, windows, at, now, windows.length === 0 ? "the status line reported no rate-limit window (plan without limits, or no response yet)" : null);
  } catch (err) {
    return build("claude", null, [], null, now, `Claude usage unreadable: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// ---------- Claude, live: `claude -p "/usage"` ----------

export const CLAUDE_USAGE_MS = 5 * 60_000;
const CLAUDE_TIMEOUT_MS = 30_000;
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** Offset of `tz` from UTC at `at`, in ms. */
function zoneOffset(at: number, tz: string): number {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" }).formatToParts(new Date(at));
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  return Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second")) - (at - (at % 1000));
}

/**
 * Parses a reset phrase such as "Dec 4 at 4pm (America/New_York)" or "Dec 8 at 10:30pm (America/New_York)".
 * Returns epoch ms, or null when the phrase has another shape. The year is the one that puts the time
 * nearest after `now`.
 */
export function parseResetPhrase(phrase: string, now: number): number | null {
  const m = /^([A-Za-z]{3})[a-z]*\s+(\d{1,2})(?:\s+at\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm))?\s*(?:\(([^)]+)\))?$/i.exec(phrase.trim());
  if (!m) return null;
  const month = MONTHS.indexOf(m[1]!.toLowerCase());
  if (month < 0) return null;
  let hour = m[3] ? Number(m[3]) % 12 : 0;
  if (m[5]?.toLowerCase() === "pm") hour += 12;
  const minute = m[4] ? Number(m[4]) : 0;
  const tz = m[6] ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const year = new Date(now).getUTCFullYear();
  for (const y of [year - 1, year, year + 1]) {
    const guess = Date.UTC(y, month, Number(m[2]), hour, minute);
    let at: number;
    try {
      at = guess - zoneOffset(guess, tz);
    } catch {
      return null; // unknown time zone
    }
    if (at > now - 86_400_000) return at;
  }
  return null;
}

interface CliUsageReading {
  binaryMissing?: boolean;
  windows: UsageWindow[];
  updatedAt: number | null;
  note: string | null;
  authError: string | null;
}

// A result envelope from the dedicated Claude command identifies its response
// body. Session/model metadata can also contain arbitrary strings.
function claudeResponse(text: string): { result: string; diagnostic: string } {
  const data: unknown = JSON.parse(text);
  if (!isObj(data) || typeof data.result !== "string") return { result: "", diagnostic: text };
  const hasSeparateError = Boolean(data.error || (Array.isArray(data.errors) && data.errors.length));
  const diagnostic = hasSeparateError
    ? data.result + "\n" + JSON.stringify({ error: data.error, errors: data.errors })
    : data.result;
  return { result: data.result, diagnostic };
}

/**
 * Parses the JSON of `claude -p "/usage" --output-format json`. Its `result` text has lines such as
 * "Current session: 5% used · resets Dec 4 at 4pm (America/New_York)" (the 5-hour window) and
 * "Current week (all models): 44% used · resets Dec 8 at 10pm (America/New_York)". Throws when no line is found.
 */
export function parseClaudeUsage(text: string, now: number): CliUsageReading {
  return parseClaudeWindows(claudeResponse(text).result, now);
}

function parseClaudeWindows(result: string, now: number): CliUsageReading {
  const windows: UsageWindow[] = [];
  const lines: [RegExp, string, number][] = [
    [/^Current session:\s*([\d.]+)% used(?:\s*·\s*resets\s+(.+))?$/m, "five_hour", 300],
    [/^Current week \(all models\):\s*([\d.]+)% used(?:\s*·\s*resets\s+(.+))?$/m, "seven_day", 10080],
  ];
  for (const [re, name, minutes] of lines) {
    const m = re.exec(result);
    if (!m) continue;
    windows.push({ name, usedPercent: Number(m[1]), resetsAt: m[2] ? parseResetPhrase(m[2], now) : null, windowMinutes: minutes });
  }
  if (windows.length === 0) throw new Error(`no usage lines in the /usage output: ${result.slice(0, 160)}`);
  return { windows, updatedAt: now, note: null, authError: null };
}

// A successful process can still return a structured provider error. Its
// ordinary result and unrelated metadata can contain arbitrary assistant text.
function commandOutputAuthError(provider: string, stdout: string, exitFailed: boolean): string | null {
  let data: unknown;
  try {
    data = JSON.parse(stdout);
  } catch {
    return exitFailed ? authErrorOf(provider, stdout) : null;
  }
  if (!isObj(data)) return exitFailed && typeof data === "string" ? authErrorOf(provider, data) : null;
  const failed = exitFailed || data.is_error === true || data.type === "error";
  const errors = failed && Array.isArray(data.errors) ? [data.error, ...data.errors] : [data.error];
  for (const error of errors) {
    if (isObj(error) && (error.type === "authentication_error" || error.code === "unauthorized" || error.status === 401)) {
      return `${provider}: usage request rejected authentication`;
    }
    const message = isObj(error) ? error.message : error;
    if (typeof message === "string") {
      const reason = authErrorOf(provider, message);
      if (reason) return reason;
    }
  }
  if (!failed) return null;
  // A failed command may give a plain message or a CLI result envelope.
  for (const field of [data.message, data.detail, data.is_error === false ? null : data.result]) {
    if (typeof field === "string") {
      const reason = authErrorOf(provider, field);
      if (reason) return reason;
    }
  }
  return null;
}

export function usageCommandAuthError(provider: string, stdout: string): string | null {
  return commandOutputAuthError(provider, stdout, false);
}

class MissingProviderBinary extends Error {}

// execFile gives us distinct channels. Keep that boundary for classification;
// its human-readable err.message can already contain a copy of stderr.
class UsageCommandFailure extends Error {
  readonly authError: string | null;

  constructor(provider: string, why: string, stdout: string, stderr: string) {
    super(`${why}\n${stdout}\n${stderr}`.trim());
    this.authError = authErrorOf(provider, stderr) ?? commandOutputAuthError(provider, stdout, true);
  }
}

function runUsageCommand(provider: "claude" | "agy", args: string[], timeout: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(provider, args, { cwd: os.tmpdir(), timeout, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (!err) return resolve(stdout);
      if (err.code === "ENOENT") return reject(new MissingProviderBinary(`the ${provider} binary was not found`));
      reject(new UsageCommandFailure(provider, err.message, stdout, stderr));
    });
  });
}

/** No shell, saved session, MCP servers or user settings. */
export function runClaudeUsage(): Promise<string> {
  return runUsageCommand("claude", ["-p", "/usage", "--output-format", "json", "--no-session-persistence", "--strict-mcp-config", "--setting-sources", ""], CLAUDE_TIMEOUT_MS);
}

export class ClaudeUsageCache {
  private reading: CliUsageReading | null = null;
  private lastStart: number | null = null;
  private running = false;
  private run: () => Promise<string>;
  private every: number;
  constructor(run: () => Promise<string> = runClaudeUsage, every: number = CLAUDE_USAGE_MS) {
    this.run = run;
    this.every = every;
  }

  /** Starts a background run when due and none is in flight. Never blocks. Returns the run, or null. */
  refreshIfDue(now: number): Promise<void> | null {
    if (this.running || (this.lastStart !== null && now - this.lastStart < this.every)) return null;
    this.running = true;
    this.lastStart = now;
    return this.run()
      .then((out) => {
        let diagnostic = out;
        try {
          const response = claudeResponse(out);
          diagnostic = response.diagnostic;
          this.reading = parseClaudeWindows(response.result, Date.now());
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          this.reading = { windows: [], updatedAt: null, note: `Claude /usage unreadable: ${msg.slice(0, 200)}`, authError: authErrorOf("claude", diagnostic) };
        }
      })
      .catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        this.reading = { binaryMissing: err instanceof MissingProviderBinary, windows: [], updatedAt: null, note: `Claude /usage unavailable: ${msg.split("\n")[0]!.slice(0, 200)}`, authError: err instanceof UsageCommandFailure ? err.authError : authErrorOf("claude", msg) };
      })
      .finally(() => {
        this.running = false;
      });
  }

  /** The cached reading (null before the first run ends); starts a refresh when due. */
  get(now: number): CliUsageReading | null {
    void this.refreshIfDue(now);
    return this.reading;
  }
}

const claudeCache = new ClaudeUsageCache();

/**
 * Claude usage: the `/usage` reading when it has windows, else the status-line file. A sign-in error
 * from `/usage` is kept on either one.
 */
export function claudeUsage(now: number = Date.now(), cache: ClaudeUsageCache = claudeCache, file: string = CLAUDE_USAGE_FILE): ProviderUsage {
  const live = cache.get(now);
  if (live && live.windows.length > 0) return build("claude", null, live.windows, live.updatedAt, now, null);
  const fromFile = readClaudeUsage(file, now);
  if (!live) return fromFile;
  return { ...fromFile, ...(live.binaryMissing && { binaryMissing: true }), authError: live.authError ?? fromFile.authError, note: fromFile.windows.length > 0 ? fromFile.note : live.note ?? fromFile.note };
}

// ---------- Antigravity ----------

export const AGY_USAGE_MS = 5 * 60_000;
const AGY_TIMEOUT_MS = 15_000;

const agyWindowName = (group: "gemini" | "other", window: unknown): { name: string; minutes: number } | null =>
  window === "weekly"
    ? { name: `${group}:weekly`, minutes: 10080 }
    : window === "5h" || window === "five_hour"
      ? { name: `${group}:five_hour`, minutes: 300 }
      : null;

/** Parses the JSON of `agy -p "/usage" --output-format json`. Throws when the shape is wrong. */
export function parseAgyUsage(text: string, now: number): CliUsageReading {
  const data: unknown = JSON.parse(text);
  const command = isObj(data) ? data.command : null;
  const info = isObj(command) ? command.data : null;
  const groups = isObj(info) ? info.groups : null;
  if (!Array.isArray(groups)) throw new Error("no command.data.groups in the /usage output");
  const windows: UsageWindow[] = [];
  const otherLeft: number[] = [];
  for (const g of groups) {
    if (!isObj(g) || !Array.isArray(g.buckets)) continue;
    const group = typeof g.name === "string" && /gemini/i.test(g.name) ? "gemini" : "other";
    for (const b of g.buckets) {
      if (!isObj(b)) continue;
      const w = agyWindowName(group, b.window);
      const remaining = num(b.remaining_fraction);
      if (!w || remaining === null) continue;
      const reset = typeof b.reset_time === "string" ? Date.parse(b.reset_time) : NaN;
      // A reset time in 1970 means the bucket is unused.
      const resetsAt = Number.isFinite(reset) && reset > 86_400_000 ? reset : null;
      const usedPercent = Math.round((1 - remaining) * 100);
      windows.push({ name: w.name, usedPercent, resetsAt, windowMinutes: w.minutes });
      if (group === "other") otherLeft.push(100 - usedPercent);
    }
  }
  const note =
    otherLeft.length > 0
      ? `Claude/GPT models inside Antigravity have a separate pool: ${Math.min(...otherLeft)}% left`
      : "no Claude/GPT pool reported";
  return { windows, updatedAt: now, note, authError: null };
}

function agyUsageOf(r: CliUsageReading | null, now: number): ProviderUsage {
  if (!r) return build("agy", null, [], null, now, "Antigravity usage not read yet");
  // Headroom counts the Gemini group only: workers run Gemini models.
  const gemini = r.windows.filter((w) => w.name.startsWith("gemini:"));
  const u = build("agy", null, r.windows, r.updatedAt, now, r.note, r.authError);
  const stale = u.stale;
  const headroom = r.updatedAt === null || stale ? null : headroomOf(gemini, now);
  return { ...u, headroom, ...(r.binaryMissing && { binaryMissing: true }) };
}

/** Runs the real command: no shell, cwd = temp dir, 15 s timeout. Rejects with the reason (stdout and stderr included). */
export function runAgyUsage(): Promise<string> {
  return runUsageCommand("agy", ["-p", "/usage", "--output-format", "json"], AGY_TIMEOUT_MS);
}

export class AgyUsageCache {
  private reading: CliUsageReading | null = null;
  private lastStart: number | null = null;
  private running = false;
  private run: () => Promise<string>;
  private every: number;
  constructor(run: () => Promise<string> = runAgyUsage, every: number = AGY_USAGE_MS) {
    this.run = run;
    this.every = every;
  }

  /** True while a run is in flight. */
  get busy(): boolean {
    return this.running;
  }

  /** Starts a background run when due and none is in flight. Never blocks. Returns the run, or null. */
  refreshIfDue(now: number): Promise<void> | null {
    if (this.running || (this.lastStart !== null && now - this.lastStart < this.every)) return null;
    this.running = true;
    this.lastStart = now;
    return this.run()
      .then((out) => {
        try {
          this.reading = parseAgyUsage(out, Date.now());
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          this.reading = { windows: [], updatedAt: null, note: `Antigravity usage unreadable: ${msg.slice(0, 200)}`, authError: authErrorOf("agy", out) };
        }
      })
      .catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        this.reading = { binaryMissing: err instanceof MissingProviderBinary, windows: [], updatedAt: null, note: `Antigravity usage unavailable: ${msg.split("\n")[0]!.slice(0, 200)}`, authError: err instanceof UsageCommandFailure ? err.authError : authErrorOf("agy", msg) };
      })
      .finally(() => {
        this.running = false;
      });
  }

  /** The cached value; starts a refresh when due. */
  get(now: number): ProviderUsage {
    void this.refreshIfDue(now);
    return agyUsageOf(this.reading, now);
  }
}

const agyCache = new AgyUsageCache();

/** The cached Antigravity reading (a background run refreshes it at most every 5 minutes). */
export function readAgyUsage(now: number = Date.now(), cache: AgyUsageCache = agyCache): ProviderUsage {
  return cache.get(now);
}

/** Herdr starts providers by command name. Quota history can outlive the CLI that produced it. */
function hasProviderBinary(provider: ProviderUsage["provider"]): boolean {
  return (process.env.PATH ?? "/usr/bin:/bin").split(path.delimiter).some((dir) => {
    const file = path.resolve(dir, provider);
    try {
      fs.accessSync(file, fs.constants.X_OK);
      return fs.statSync(file).isFile();
    } catch {
      return false;
    }
  });
}

export function readUsageWithCaches(now: number, claude: ClaudeUsageCache, agy: AgyUsageCache): ProviderUsage[] {
  return [claudeUsage(now, claude), readCodexUsage(CODEX_SESSIONS_DIR, now), readAgyUsage(now, agy)]
    .map((u) => (u.binaryMissing || hasProviderBinary(u.provider)) ? u : { ...u, binaryMissing: true });
}

export function readUsage(now: number = Date.now()): ProviderUsage[] {
  return readUsageWithCaches(now, claudeCache, agyCache);
}
