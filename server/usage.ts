// Subscription usage per provider. Codex: the rate_limits object in the newest rollout file.
// Claude: `claude -p "/usage"` (both windows), else the file the Claude status line script writes.
// Antigravity: `agy -p "/usage"`.
// Every reader fails open: an error becomes a note, never a throw.

import { execFile } from "node:child_process";
import fs from "node:fs";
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

/**
 * Text that means "the user must sign in again" (provider output, exit text, pane lines).
 * For a 401, confirm an auth detail is present but leave its words intact for the pane classifier.
 */
export const AUTH_PATTERN =
  /not (?:logged|signed) in|please (?:log|sign) ?in(?: again)?|(?:log|sign) ?in (?:again|required|expired)|run \S*\/login|unauthori[sz]ed|\b401\b(?=[^\n]{0,40}(?:unauthori|auth|token))[ \t]*(?:[:–—-][ \t]*)?(?:unauthori[sz]ed\b)?|auth(?:entication)? (?:error|failed|expired)|token (?:has )?(?:expired|invalid)|(?:invalid|missing|expired|no) (?:api )?credentials|session expired/i;

/** Valid time units for expiry warnings, so a wrapped next-line failure ("in 3\nNot logged in") is never consumed. */
const EXPIRY_TIME_UNIT = String.raw`(?:seconds?|secs?|minutes?|mins?|hours?|hrs?|days?|weeks?|wks?|months?|mos?|years?|yrs?|moments?)\b`;
const EXPIRY_DATE = String.raw`(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?|mon(?:day)?|tue(?:s(?:day)?)?|wed(?:nesday)?|thu(?:r(?:s(?:day)?)?)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?|\d{1,4}[-/]\d{1,2}(?:[-/]\d{2,4})?)\b`;

/** The time part of an expiry warning: "in 3 days", "tomorrow", "soon", "on Dec 9", "at 5pm". Future only. */
const EXPIRY_WHEN = String.raw`(?:(?:in|within)\s+(?:about\s+|less\s+than\s+|the\s+next\s+)?(?:\d+[ \t]*[smhdwy]\b|\d+\s*${EXPIRY_TIME_UNIT}|(?:(?:an?|one|two|three|four|five|six|seven|eight|nine|ten)\s+(?:few\s+)?|few\s+|the\s+)?${EXPIRY_TIME_UNIT})|soon\b|shortly\b|tomorrow\b|today\b|tonight\b|on\s+${EXPIRY_DATE}(?:[ \t]+\d{1,2}\b)?(?:,?[ \t]+\d{4}\b)?|at\s+(?:\d{1,2}(?::\d{2})?(?:[ \t]*(?:am|pm))?|noon|midnight)\b)`;

/** A terminal can wrap between words of the explicit "run /login to renew" instruction. */
const HINT_SPACE = String.raw`(?:[ \t]+|[ \t]*\r?\n[ \t]*)`;
const LOGIN_ARG = "(?:`/login`|\\S*/login\\b)";
const LOGIN_CMD = String.raw`(?:please${HINT_SPACE})?run${HINT_SPACE}${LOGIN_ARG}`;
const TO_RENEW = String.raw`${HINT_SPACE}to${HINT_SPACE}renew\b`;
const CMD_END = String.raw`(?=[ \t]*(?:$|[\r\n.,;!?)"'\]│|]|\\n))`;

/** A command on the next line belongs to the warning only with a connector or explicit renewal wording. */
const HINT_CONNECTOR = String.raw`(?:[ \t]+|[ \t]*\.[ \t]*|${HINT_SPACE}?[·|,;:–—-]${HINT_SPACE}?)`;
const EXPIRY_RENEW = String.raw`(?:${HINT_CONNECTOR}${LOGIN_CMD}(?:${TO_RENEW}|${CMD_END})|[ \t]*\r?\n[ \t]*${LOGIN_CMD}${TO_RENEW})`;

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
    if (m[0].length === 0) EXPIRY_WARNING_PATTERN.lastIndex++;
  }
  return matched ? out + text.slice(last) : text;
}

function stripWarningsInJsonValue(value: unknown, leaves: string[]): { value: unknown; changed: boolean } {
  if (typeof value === "string") {
    const stripped = stripWarningsInText(value);
    leaves.push(stripped);
    return { value: stripped, changed: stripped !== value };
  }
  if (Array.isArray(value)) {
    let changed = false;
    const out = value.map((item) => {
      const r = stripWarningsInJsonValue(item, leaves);
      if (r.changed) changed = true;
      return r.value;
    });
    return { value: out, changed };
  }
  if (isObj(value)) {
    let changed = false;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      const r = stripWarningsInJsonValue(v, leaves);
      if (r.changed) changed = true;
      out[k] = r.value;
    }
    return { value: out, changed };
  }
  return { value, changed: false };
}

const LEADING_CHROME = /^[\s│|┃║●⎿⏺•*\-–—✗✘✖×!⚠️]+/u;
const TRAILING_CHROME = /[\s│|┃║]+$/;
const TRAILING_JSON_CHROME = /[\s│|┃║.,;]+$/;
const FRAMED_JSON_PREFIX =
  /^(?:(?:(?:api|auth(?:entication)?)\s+)?(?:error|err|fatal|warning|warn)|http|status)(?:\s*[:=]\s*|\s+)(?:\d{3}\b\s*[:=-]?\s*)?$|^\d{3}\b\s*[:=-]?\s*$/i;
const FRAMED_JSON_START = /^\{\s*"(?:type|error|message|detail|status|code)"\s*:/i;

interface StrippedFramedJson {
  changed: boolean;
  stripped: string;
  prefix: string;
  suffix: string;
  jsonStripped: string;
  leaves: string[];
}

function tryStripJson(raw: string): { changed: boolean; stripped: string; leaves: string[] } | null {
  const trimmed = raw.trim();
  if (!trimmed || (trimmed[0] !== "{" && trimmed[0] !== "[")) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!isObj(parsed) && !Array.isArray(parsed)) return null;
  const leaves: string[] = [];
  const res = stripWarningsInJsonValue(parsed, leaves);
  return {
    changed: res.changed,
    stripped: res.changed ? JSON.stringify(res.value) : raw,
    leaves,
  };
}

/**
 * Decodes standalone or prefixed JSON (e.g. `Warning: {"message":"..."}`) before stripping expiry warnings,
 * so escaped `\n` inside multiline renewal warnings is stripped rather than leaving a bare renew command behind.
 */
function tryStripFramedJson(raw: string): StrippedFramedJson | null {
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
    const j = tryStripJson(raw.slice(pos, end));
    if (!j) continue;
    const cleanPrefix = prefix.replace(LEADING_CHROME, "");
    const isFramed = cleanPrefix.length === 0 || FRAMED_JSON_PREFIX.test(cleanPrefix);
    if (!isFramed && !j.changed) return null;
    const strippedPrefix = stripWarningsInText(prefix);
    const suffix = raw.slice(end);
    const strippedSuffix = stripWarningsInText(suffix);
    const changed = j.changed || strippedPrefix !== prefix || strippedSuffix !== suffix;
    return {
      changed,
      stripped: changed ? `${strippedPrefix}${j.stripped}${strippedSuffix}` : raw,
      prefix: strippedPrefix,
      suffix: strippedSuffix,
      jsonStripped: j.stripped,
      leaves: j.leaves,
    };
  }
  return null;
}

// Usage commands can put a JSON document between an error header and stderr.
// Match brackets outside JSON strings to keep a pretty-printed record together.
function* usageOutputRecords(text: string): Generator<string | StrippedFramedJson> {
  let pending: string[] = [];
  let depth = 0;
  for (const line of text.split("\n")) {
    if (pending.length === 0) {
      const open = line.search(/[\[{]/);
      if (open < 0) {
        yield line;
        continue;
      }
      const prefix = line.slice(0, open).replace(LEADING_CHROME, "");
      if (prefix && !FRAMED_JSON_PREFIX.test(prefix)) {
        yield tryStripFramedJson(line) ?? line;
        continue;
      }
    }
    pending.push(line);
    for (const [token] of line.matchAll(/"(?:\\.|[^"\\])*"|[{}\[\]]/g)) {
      if (token === "{" || token === "[") depth++;
      if (token === "}" || token === "]") depth--;
    }
    if (depth > 0) continue;
    const json = tryStripFramedJson(pending.join("\n"));
    if (json) {
      yield json;
    } else {
      for (const raw of pending) yield tryStripFramedJson(raw) ?? raw;
    }
    pending = [];
    depth = 0;
  }
  for (const raw of pending) yield tryStripFramedJson(raw) ?? raw;
}

/**
 * `text` with every expiry warning (and its renew hint) taken out, so only real failures are left to match.
 * JSON payloads (whole text, standalone JSON lines, or prefixed JSON lines) are decoded first so escaped `\n`
 * in multiline warnings is stripped the same way as plain text.
 */
export function stripExpiryWarnings(text: string): string {
  const whole = tryStripFramedJson(text);
  if (whole) return whole.stripped;
  if (!text.includes("{") && !text.includes("[")) return stripWarningsInText(text);
  const out: string[] = [];
  let plain: string[] = [];
  const flushPlain = () => {
    if (plain.length === 0) return;
    out.push(stripWarningsInText(plain.join("\n")));
    plain = [];
  };
  for (const record of usageOutputRecords(text)) {
    if (typeof record === "string") plain.push(record);
    else {
      flushPlain();
      out.push(record.stripped);
    }
  }
  flushPlain();
  return out.join("\n");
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

function matchAuthInJson(j: { stripped: string; leaves: string[] }): string | null {
  for (const leaf of j.leaves) {
    const hit = matchAuthInPlain(leaf);
    if (hit) return hit;
  }
  return matchAuthInPlain(j.stripped);
}

function matchAuthInFramedJson(j: StrippedFramedJson): string | null {
  return (
    matchAuthInPlain(j.prefix) ??
    matchAuthInJson({ stripped: j.jsonStripped, leaves: j.leaves }) ??
    matchAuthInPlain(j.suffix) ??
    matchAuthInPlain(j.stripped)
  );
}

/** A short reason with the provider name when `text` says the provider needs a sign-in; otherwise null. */
export function authErrorOf(provider: string, text: string): string | null {
  const whole = tryStripFramedJson(text);
  if (whole) {
    const hit = matchAuthInFramedJson(whole);
    return hit ? `${provider}: ${hit}` : null;
  }
  let plain: string[] = [];
  const checkPlain = (): string | null => {
    if (plain.length === 0) return null;
    const hit = matchAuthInPlain(stripWarningsInText(plain.join("\n")));
    plain = [];
    return hit;
  };
  for (const record of usageOutputRecords(text)) {
    if (typeof record === "string") plain.push(record);
    else {
      const hit = checkPlain() ?? matchAuthInFramedJson(record);
      if (hit) return `${provider}: ${hit}`;
    }
  }
  const tail = checkPlain();
  return tail ? `${provider}: ${tail}` : null;
}

// Framing labels that can precede a real CLI error without being the auth match itself.
// Intentionally excludes `auth(entication) error/failed` so those phrases remain in `body` for AUTH_PATTERN.
const CLI_LABEL_PREFIX =
  /^(?:(?:(?:api|oauth|login|session|cli|http|request|server|claude|codex|agy|antigravity)\s+)?(?:error|err|fatal|warning|warn|failed|failure)|(?:claude|codex|agy|antigravity)|http|status)(?:\s*[:=-]\s*|\s+(?=\d{3}\b))/i;
const PROSE_PREFIX_WORD =
  /^(?:i|we|my|our|says?|said|prints?|printed|outputs?|wrote|writes?|shows?|showed|displays?|displayed|returns?|returned|emits?|emitted|produces?|produced|expects?|expected|when|if|then|before|after|because|so|that|should|must|still|also|note|means?|case|line|pane|test|tests|tested|testing|fix|fixed|fixture|fixtures|example|examples|sample|checked|added|updated|changed|verified|where|here)$/i;
const PRIOR_PROSE_RE =
  /\b(?:i|my|i'm|i've|test|tests|tested|testing|fixture|fixtures|regression|scanner|parser|matcher|classifier|pattern|regex|false\s+positive|false\s+negative|error\s+message|error\s+string|error\s+text|pane\s+tail|pane\s+scan|authError\w*|isCliAuthLine|says?|said|prints?|printed|outputs?|wrote|writes?|sees?|saw|shows?|showed|displays?|displayed|here\s+is|for\s+example|such\s+as|banner|docs|documentation|readme|summary|notes?|prompts?|worker|coordinator)\b|\b(?:we|our|we're|we've)\s+(?:fixed|changed|updated|added|checked|tested|verified|block|handle|strip|parse|scan|match|check|expect|ignore|suppress|alert|dispatch|flag|report|use)\b|(?:\b(?:server|test|web|shared)\/\S+|\.(?:ts|tsx|js|mjs|json)\b|\bpr\s*#\d+|\bissue\s*#\d+)/i;
const CLAUSE_META_PROSE_RE =
  /\b(?:i|we|my|our|i'm|i've|we're|we've|test|tests|tested|testing|fixture|fixtures|regression|scanner|parser|matcher|classifier|pattern|regex|false\s+positive|false\s+negative|false\s+alert|sign-in\s+alert|error\s+message|error\s+string|error\s+text|warning\s+hint|renewal\s+warning|expiry\s+warning|pane\s+tail|pane\s+scan|code\s+fence|code\s+block|authError\w*|isCliAuthLine)\b|(?:\b(?:server|test|web|shared)\/\S+|\.(?:ts|tsx|js|mjs|json)\b|\bpr\s*#\d+|\bissue\s*#\d+)/i;
const SUFFIX_PREDICATE_RE =
  /\b(?:is|isn't|are|aren't|was|wasn't|were|weren't|does|doesn't|do|don't|did|didn't|will|won't|would|wouldn't|should|shouldn't|must|mustn't|can|can't|cannot|could|couldn't|may|might|triggers?|triggered|raises?|raised|fires?|fired|causes?|caused|produces?|produced|returns?|returned|matches?|matched|blocks?|blocked|alerts?|alerted|flags?|flagged|marks?|marked|sets?|skips?|skipped|drops?|dropped|clears?|cleared|rejects?|rejected|accepts?|accepted|detects?|detected|expects?|expected|implies?|implied|means?|meant|shows?|showed|shown|appears?|appeared|happens?|happened|occurs?|occurred|indicates?|indicated|signals?|signaled|keeps?|kept|leaves?|left|passes?|passed|works?|worked|stays?|remains?|checks?|checked|verifies?|verified|says?|said|prints?|printed|outputs?|wrote|writes?|handles?|handled|ignores?|ignored|suppresses?|suppressed|hides?|hidden|breaks?|fixes?|fixed)\b/i;
const SUFFIX_NARRATIVE_LEAD_RE =
  /^(?:when|whenever|if|unless|whether|where|which|that|so|than|as|vs\.?|versus|instead\s+of|rather\s+than|followed\s+by|inside|outside|without|unlike|no\s+longer|still|never|always|only|also|now|previously|currently)\b/i;
const IMPERATIVE_PREFIX_RE = /^(?:please|try)\b/i;
const SPANS = [/"[^"]*"/g, /`[^`]*`/g, /\([^)]*\)/g, /“[^”]*”/g, /(?<!\w)'[^']*'(?!\w)/g];
const count = (s: string, c: string) => s.split(c).length - 1;

function maskSpans(s: string): string {
  let out = s;
  for (const span of SPANS) out = out.replace(span, '""');
  return out;
}

function classifyFramedJsonError(content: string): "auth" | "non-auth" | "not-framed" {
  const brace = content.indexOf("{");
  if (brace <= 0) return "not-framed";
  const prefix = content.slice(0, brace);
  if (!FRAMED_JSON_PREFIX.test(prefix)) return "not-framed";
  const rawJson = content.slice(brace).replace(TRAILING_JSON_CHROME, "");
  const j = tryStripJson(rawJson);
  if (j) {
    if (matchAuthInJson(j) !== null) return "auth";
    if (AUTH_PATTERN.test(`${prefix}${j.stripped}`)) return "auth";
    return "non-auth";
  }
  // Keep a long JSON API error line when the terminal wrapped before its closing brace.
  if (FRAMED_JSON_START.test(rawJson) && count(rawJson, "{") > count(rawJson, "}")) {
    return AUTH_PATTERN.test(content) ? "auth" : "non-auth";
  }
  return "not-framed";
}

// These diagnostic introductions can precede the actual auth match in the same sentence.
const DIAGNOSTIC_INTRO =
  /^(?:sorry|(?:your|the) (?:session|subscription|token|login) (?:has |is )?(?:expired|invalid|revoked)|(?:failed|unable) to (?:refresh|renew|verify) (?:the |your )?(?:access |refresh )?(?:token|credentials))\s*[:,]\s*/i;

// Auth diagnostics can include a reason or a recovery instruction with a finite verb.
const DIAGNOSTIC_DETAIL =
  /^(?:(?:because )?(?:(?:the|your) )?(?:access |refresh )?(?:token|session|subscription|credentials?|api keys?|auth(?:entication)?) (?:is|are|has|have) (?:expired|invalid|missing|revoked|required)|(?:and )?(?:cannot|could not|can't) be (?:refreshed|renewed)|so (?:that )?you can (?:continue|proceed|retry))$/i;

function isCleanPrefix(prefix: string, clause: string, atUnlabeledStart: boolean): boolean {
  if (CLAUSE_META_PROSE_RE.test(prefix)) return false;
  prefix = prefix.trimStart().replace(DIAGNOSTIC_INTRO, "");
  const words = prefix.split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  if (words.some((w) => w === '""' || PROSE_PREFIX_WORD.test(w.replace(/[:.,;!?]+$/, "")))) return false;
  if (atUnlabeledStart && /^[a-z]/.test(clause)) return false;
  if (IMPERATIVE_PREFIX_RE.test(prefix.trim()) && !/[,;]/.test(prefix) && words.length <= 6) return true;
  if (words.length > 3 || /[,;]/.test(prefix)) return false;
  return true;
}

function isCleanSuffix(suffix: string): boolean {
  const trimmed = suffix.trim();
  if (!trimmed) return true;
  const body = trimmed.replace(/[.!?]+$/, "").trim();
  if (!body) return true;
  if (CLAUSE_META_PROSE_RE.test(body)) return false;
  if (DIAGNOSTIC_DETAIL.test(body.replace(/^[:,—–-]\s*/, ""))) return true;

  // Colon detail (e.g. "Authentication failed: your token is invalid") permits diagnostic text
  // unless it carries meta-commentary ("Not logged in: this is what we check").
  if (body.startsWith(":")) {
    const detail = body.slice(1).trim();
    if (!detail) return true;
    if (/^(?:""\s*)*(?:this|that|it)\s+(?:is|was|means|triggers|checks|verifies)\b/i.test(detail)) return false;
    if (
      /\b(?:triggers?|raises?|fires?|matches?|blocks?|alerts?|flags?|checks?|verifies?|prints?|says?|said|fixed|ignores?|suppresses?)\b/i.test(
        detail,
      )
    ) {
      return false;
    }
    return true;
  }

  // Arrow / equality notation (e.g. "Not logged in -> marks the provider unavailable").
  if (/^(?:""\s*)*(?:->|=>|→|=)/.test(body)) return false;

  // Imperative continuation after a comma (e.g. "OAuth token has expired, please obtain a new token...").
  if (/^,\s*please\b/i.test(body)) return true;

  // Appositive prose after a comma or dash (e.g. "Not logged in, the error from Claude").
  if (/^(?:""\s*)*[,—–-]\s*(?:the|a|an|this|that)\b/i.test(body)) return false;

  const strippedLead = body.replace(/^(?:""\s*)+/, "").replace(/^[,—–-]\s*/, "").trim();
  if (!strippedLead) return true;
  if (SUFFIX_NARRATIVE_LEAD_RE.test(strippedLead)) return false;
  if (SUFFIX_PREDICATE_RE.test(strippedLead)) return false;
  const words = strippedLead.split(/\s+/).filter((w) => w && w !== '""');
  if (words.length > 8) return false;
  return true;
}

/**
 * Classifies one pane line as real CLI sign-in output vs agent prose or a quoted/JSON example.
 * Framed JSON API errors require an explicit error/HTTP/status prefix before `{` (never bare JSON) and decode
 * the JSON payload before matching. Plain CLI lines reject code escapes and unbalanced delimiters, mask quoted,
 * backticked, and parenthesized spans before matching, strip recognized non-auth CLI error labels, and check
 * surrounding sentences plus both sides of the matched clause so multi-sentence CLI instructions (e.g. Codex refresh
 * token errors) match while assistant prose discussing an auth phrase does not.
 */
export function isCliAuthLine(line: string): boolean {
  const content = line.trim().replace(LEADING_CHROME, "").replace(TRAILING_CHROME, "");
  if (!content) return false;

  const framed = classifyFramedJsonError(content);
  if (framed === "auth") return true;
  if (framed === "non-auth") return false;

  if (/\\["'n]/.test(content)) return false;
  if (
    count(content, '"') % 2 ||
    count(content, "`") % 2 ||
    count(content, "(") !== count(content, ")") ||
    count(content, "[") !== count(content, "]")
  ) {
    return false;
  }

  const labelMatch = CLI_LABEL_PREFIX.exec(content);
  const hasCliLabel = labelMatch !== null;
  // A CLI label may quote its entire diagnostic. Keep quotes in prose masked.
  const message = hasCliLabel
    ? content.slice(labelMatch[0].length).replace(/^"([^"]+)"([.!?]?)$/, "$1$2")
    : content;
  const body = maskSpans(message.replace(/\b(run\s+)`\/login`/gi, "$1/login"));
  // Keep separators for colon and dash details. An ellipsis in an example
  // belongs to its sentence even when the next words resemble a diagnostic.
  const parts = body.split(
    hasCliLabel
      ? /((?:[!?]|(?<!\.)\.)\s+|\s*[·|]\s*|\s*;\s*|,\s+and\s+|(?<!\b\d{3}\s*)(?::|\s+[–—-])\s+)/i
      : /((?:[!?]|(?<!\.)\.)\s+|\s*[·|]\s*|\s*;\s*|,\s+and\s+)/i,
  );

  // An auth phrase can be the first sentence of an agent's commentary.
  let foundAuth = false;
  for (let i = 0; i < parts.length; i += 2) {
    const clause = parts[i]!.trim();
    if (!clause) continue;
    const m = AUTH_PATTERN.exec(clause);
    if (!m) {
      if (PRIOR_PROSE_RE.test(clause)) return false;
      // A conjunction continues a diagnostic. Splitting arbitrary prose here
      // would let a quoted or wrapped example look like a new diagnostic.
      if (!foundAuth && /^,\s+and\s+$/i.test(parts[i + 1] ?? "") && !DIAGNOSTIC_DETAIL.test(clause)) return false;
      if (foundAuth) {
        const separator = parts[i - 1]!.trim();
        const detail = /^[:–—-]$/.test(separator) ? separator + " " + clause : clause;
        if (!isCleanSuffix(detail)) return false;
      }
      continue;
    }
    const prefix = clause.slice(0, m.index);
    const suffix = clause.slice(m.index + m[0].length);
    if (!isCleanPrefix(prefix, clause, !hasCliLabel && i === 0) || !isCleanSuffix(suffix)) return false;
    foundAuth = true;
  }
  return foundAuth;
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

interface ClaudeReading {
  windows: UsageWindow[];
  updatedAt: number | null;
  note: string | null;
  authError: string | null;
}

/**
 * Parses the JSON of `claude -p "/usage" --output-format json`. Its `result` text has lines such as
 * "Current session: 5% used · resets Dec 4 at 4pm (America/New_York)" (the 5-hour window) and
 * "Current week (all models): 44% used · resets Dec 8 at 10pm (America/New_York)". Throws when no line is found.
 */
export function parseClaudeUsage(text: string, now: number): ClaudeReading {
  const data: unknown = JSON.parse(text);
  const result = isObj(data) && typeof data.result === "string" ? data.result : "";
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

/** Runs the real command: no shell, cwd = temp dir, no MCP servers, no settings (so no hooks or status line), nothing saved. */
export function runClaudeUsage(): Promise<string> {
  const args = ["-p", "/usage", "--output-format", "json", "--no-session-persistence", "--strict-mcp-config", "--setting-sources", ""];
  return new Promise((resolve, reject) => {
    execFile("claude", args, { cwd: os.tmpdir(), timeout: CLAUDE_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (!err) return resolve(stdout);
      const code = (err as NodeJS.ErrnoException).code;
      const why = code === "ENOENT" ? "the claude binary was not found" : err.message;
      reject(new Error(`${why}\n${String(stdout ?? "")}\n${String(stderr ?? "")}`.trim()));
    });
  });
}

export class ClaudeUsageCache {
  private reading: ClaudeReading | null = null;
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
        try {
          this.reading = parseClaudeUsage(out, Date.now());
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          this.reading = { windows: [], updatedAt: null, note: `Claude /usage unreadable: ${msg.slice(0, 200)}`, authError: authErrorOf("claude", out) };
        }
      })
      .catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        this.reading = { windows: [], updatedAt: null, note: `Claude /usage unavailable: ${msg.split("\n")[0]!.slice(0, 200)}`, authError: authErrorOf("claude", msg) };
      })
      .finally(() => {
        this.running = false;
      });
  }

  /** The cached reading (null before the first run ends); starts a refresh when due. */
  get(now: number): ClaudeReading | null {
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
  return { ...fromFile, authError: live.authError ?? fromFile.authError, note: fromFile.windows.length > 0 ? fromFile.note : live.note ?? fromFile.note };
}

// ---------- Antigravity ----------

export const AGY_USAGE_MS = 5 * 60_000;
const AGY_TIMEOUT_MS = 15_000;

interface AgyReading {
  windows: UsageWindow[];
  updatedAt: number | null;
  note: string | null;
  authError: string | null;
}

const agyWindowName = (group: "gemini" | "other", window: unknown): { name: string; minutes: number } | null =>
  window === "weekly"
    ? { name: `${group}:weekly`, minutes: 10080 }
    : window === "5h" || window === "five_hour"
      ? { name: `${group}:five_hour`, minutes: 300 }
      : null;

/** Parses the JSON of `agy -p "/usage" --output-format json`. Throws when the shape is wrong. */
export function parseAgyUsage(text: string, now: number): AgyReading {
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

function agyUsageOf(r: AgyReading | null, now: number): ProviderUsage {
  if (!r) return build("agy", null, [], null, now, "Antigravity usage not read yet");
  // Headroom counts the Gemini group only: workers run Gemini models.
  const gemini = r.windows.filter((w) => w.name.startsWith("gemini:"));
  const u = build("agy", null, r.windows, r.updatedAt, now, r.note, r.authError);
  const stale = u.stale;
  const headroom = r.updatedAt === null || stale ? null : headroomOf(gemini, now);
  return { ...u, headroom };
}

/** Runs the real command: no shell, cwd = temp dir, 15 s timeout. Rejects with the reason (stdout and stderr included). */
export function runAgyUsage(): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("agy", ["-p", "/usage", "--output-format", "json"], { cwd: os.tmpdir(), timeout: AGY_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (!err) return resolve(stdout);
      const code = (err as NodeJS.ErrnoException).code;
      const why = code === "ENOENT" ? "the agy binary was not found" : err.message;
      reject(new Error(`${why}\n${String(stdout ?? "")}\n${String(stderr ?? "")}`.trim()));
    });
  });
}

export class AgyUsageCache {
  private reading: AgyReading | null = null;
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
          const auth = authErrorOf("agy", out.includes('"groups"') ? "" : out);
          if (auth) this.reading.authError = auth;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          this.reading = { windows: [], updatedAt: null, note: `Antigravity usage unreadable: ${msg.slice(0, 200)}`, authError: authErrorOf("agy", out) ?? authErrorOf("agy", msg) };
        }
      })
      .catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        this.reading = { windows: [], updatedAt: null, note: `Antigravity usage unavailable: ${msg.split("\n")[0]!.slice(0, 200)}`, authError: authErrorOf("agy", msg) };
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

export function readUsage(now: number = Date.now()): ProviderUsage[] {
  return [claudeUsage(now), readCodexUsage(CODEX_SESSIONS_DIR, now), readAgyUsage(now)];
}
