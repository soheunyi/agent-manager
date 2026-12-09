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
const MAX_USAGE_OUTPUT_BYTES = 4 * 1024 * 1024;

// Use the subprocess limit for direct and injected readers as well. Never
// classify a clipped prefix or suffix as if it were a complete diagnostic.
function exceedsUsageOutputLimit(text: string): boolean {
  return Buffer.byteLength(text, "utf8") > MAX_USAGE_OUTPUT_BYTES;
}

export const CODEX_SESSIONS_DIR = path.join(os.homedir(), ".codex", "sessions");
export const CLAUDE_USAGE_FILE = path.join(os.homedir(), ".config", "agent-manager", "usage", "claude.json");

const CLAUDE_MISSING_NOTE =
  "no reading yet: the Claude status line writes it while a Claude Code session runs (npm run skill:install)";

// Kept for the existing pane-text reader in health.ts.
export const AUTH_PATTERN =
  /not (?:logged|signed) in|please (?:log|sign) ?in|(?:log|sign) ?in (?:again|required|expired)|run \S*\/login|unauthori[sz]ed|\b401\b[^\n]{0,40}(?:unauthori|auth|token)|auth(?:entication)? (?:error|failed|expired)|token (?:has )?(?:expired|invalid)|(?:invalid|missing|expired|no) (?:api )?credentials|session expired/i;

const SERVICE_OUTAGE = /\b(?:503|unavailable|outage)\b/i;
const GENERIC_AUTH_LABEL = /\bauth(?:entication)? (?:errors?|failed)\b/gi;
const CREDENTIAL_DENIAL = /\b(?:invalid (?:api key|token)|(?:api key|credentials?|token|session) (?:(?:is|are|was|has been) )?(?:invalid|revoked|expired|denied))\b/i;

function authMatch(text: string, outage = false): RegExpExecArray | null {
  // Keep the reported position when removing an ambiguous label such as "Authentication error: HTTP 503".
  const diagnostic = outage ? text.replace(GENERIC_AUTH_LABEL, label => " ".repeat(label.length)) : text;
  return AUTH_PATTERN.exec(diagnostic) ?? CREDENTIAL_DENIAL.exec(diagnostic);
}

/** The future-expiry clause introduces a renewal advisory; its date is free text. */
const EXPIRY_WARNING_PATTERN = /(?:[⚠!]\uFE0F?\s*)?(?:\byour\s+)?(?:(?:claude|oauth|api)\s+)?\b(?:login|log-in|session|token|credentials?|subscription|authentication|auth)\s+(?:(?:is|are|will)\s+)?(?:about\s+to\s+expire|expires?|expiring)\b/gi;
const HINT_SPACE = String.raw`(?:[ \t]+|[ \t]*\r?\n[ \t]*)`;
const LOGIN_CMD = String.raw`(?:please${HINT_SPACE})?run${HINT_SPACE}` + "(?:`/login`|\\S*/login\\b)";
const TO_RENEW = String.raw`${HINT_SPACE}to${HINT_SPACE}renew\b`;
const CMD_END = String.raw`(?=[ \t]*(?:$|[\r\n.,;:!?·–—)"'\]│|]|\\n))`;
const EXPIRY_OR_HINT = new RegExp(String.raw`(${EXPIRY_WARNING_PATTERN.source})|\b${LOGIN_CMD}(?:(${TO_RENEW})|${CMD_END})\)?[.,;]?`, "gi");

function stripWarningsInText(text: string): string {
  let out = "";
  let last = 0;
  let afterExpiry = false;
  for (const match of text.matchAll(EXPIRY_OR_HINT)) {
    const gap = text.slice(last, match.index);
    const future = Boolean(match[1]);
    const explicitRenewal = Boolean(match[2]);
    // A command on a new line needs an explicit connector or renewal wording.
    // Retain intervening denials, including when the hint itself is advisory.
    const attached = !future && afterExpiry && !/\n[ \t\r]*\n/.test(gap) &&
      (!gap.includes("\n") || /·[ \t]*$/.test(gap) || explicitRenewal) &&
      !authMatch(gap) &&
      !/(?:^|[.,;·!?])[ \t]*(?:(?:HTTP|API)\s+)?(?:Error|401)\s*:/im.test(gap);
    afterExpiry = future;
    if (!future && !explicitRenewal && !attached) continue;
    if (!attached) out += text.slice(last, match.index);
    out += "\n";
    last = match.index + match[0].length;
  }
  return last ? out + text.slice(last) : text;
}

function matchAuthInPlain(text: string, serviceUnavailable = false): string | null {
  const outage = serviceUnavailable || SERVICE_OUTAGE.test(text);
  for (const raw of stripWarningsInText(text).split("\n")) {
    const line = raw.trim();
    const hit = authMatch(line, outage);
    if (hit) {
      const start = Math.max(0, hit.index - 30);
      return line.slice(start, start + 120).trim();
    }
  }
  return null;
}

/** Diagnostic output from a failed usage command, including rejected custom runners. */
export function authErrorOf(provider: string, text: string): string | null {
  return commandOutputAuthError(provider, text, "failed");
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

/**
 * Parses the JSON of `claude -p "/usage" --output-format json`. Its `result` text has lines such as
 * "Current session: 5% used · resets Dec 4 at 4pm (America/New_York)" (the 5-hour window) and
 * "Current week (all models): 44% used · resets Dec 8 at 10pm (America/New_York)". Throws when no line is found.
 */
export function parseClaudeUsage(text: string, now: number): CliUsageReading {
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

// A successful process can still return a structured provider error. Its
// ordinary result and unrelated metadata can contain arbitrary assistant text.
type CommandOutcome = "success" | "failed" | "unreadable Claude quota";

function commandOutputAuthError(provider: string, output: string, outcome: CommandOutcome): string | null {
  if (exceedsUsageOutputLimit(output)) return null;
  try {
    return responseAuthError(provider, JSON.parse(output), outcome);
  } catch {
    // JSON-mode stdout from a successful command must be a complete response.
    if (outcome === "success") return null;
  }

  const lines = output.split("\n");
  const plain: string[] = [];
  const plainReason = () => {
    const reason = matchAuthInPlain(plain.join("\n"));
    return reason ? `${provider}: ${reason}` : null;
  };
  for (let i = 0; i < lines.length; i++) {
    // A bracketed log tag names the emitter. JSON values inside arrays retain their delimiters.
    const line = lines[i]!.replace(/^[ \t]*\[[^\[\]{}"\r\n]+\](?:[ \t]+|$)/, "").trimStart();
    const open = line.search(/\{|\[(?=\s*(?:$|[{"\[\]\d-]|true\b|false\b|null\b))/);
    if (open < 0) {
      // Orphaned object properties and terminal borders are not diagnostics.
      if (!/^["}\]│┃║]/.test(line)) plain.push(line);
      continue;
    }

    const prefix = line.slice(0, open).trim();
    const label = /^(?:API )?Error:\s*/i.exec(prefix);
    const detail = prefix.slice(label?.[0].length ?? 0);
    // An explicit denial before the payload belongs to the failed stream. Auth
    // words inside an arbitrary log prefix or a metadata field do not.
    if (outcome === "failed" && authMatch(detail, true)?.index === 0) plain.push(prefix);
    const prior = plainReason();
    if (prior) return prior;
    plain.length = 0;
    const start = i;
    let body = line.slice(open);
    let depth = scanJsonLine(body).depthChange;
    // JSON strings cannot span physical lines. Stop at independent log text even
    // when an earlier record was clipped. Never parse an inner property by itself.
    while (depth > 0 && i + 1 < lines.length) {
      const next = scanJsonLine(lines[i + 1]!);
      if (!next.onlyJsonTokens) break;
      depth += next.depthChange;
      i++;
    }
    const errorHeader = label && (!detail || (outcome === "failed" && /^401\s*:?$/.test(detail)));
    if (depth !== 0 || (prefix && !errorHeader)) continue;
    if (i > start) body += "\n" + lines.slice(start + 1, i + 1).join("\n");
    try {
      const reason = responseAuthError(provider, JSON.parse(body), outcome);
      if (reason) return reason;
    } catch {
      // Braced log context is opaque. Continue with the next diagnostic.
    }
  }
  return plainReason();
}

// Count open delimiters even in malformed records, so their children stay opaque.
// JSON.parse validates a whole record before any field can become evidence.
function scanJsonLine(line: string): { depthChange: number; onlyJsonTokens: boolean } {
  const scalar = /[ \t\r,:]+|true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
  let depth = 0;
  let quoted = false;
  let onlyJsonTokens = true;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted && ch === "\\") i++;
    else if (ch === '"') quoted = !quoted;
    else if (!quoted) {
      if (ch === "{" || ch === "[") depth++;
      else if (ch === "}" || ch === "]") depth--;
      else if (onlyJsonTokens) {
        scalar.lastIndex = i;
        if (scalar.test(line)) i = scalar.lastIndex - 1;
        else onlyJsonTokens = false;
      }
    }
  }
  return { depthChange: depth, onlyJsonTokens: onlyJsonTokens && !quoted };
}

function credentialRejection(error: Record<string, unknown>, outage: boolean): boolean {
  return error.status === 401 || error.code === "unauthorized" || (!outage && error.type === "authentication_error");
}

function responseAuthError(provider: string, data: unknown, outcome: CommandOutcome): string | null {
  const failedCommand = outcome !== "success";
  for (const record of Array.isArray(data) ? data : [data]) {
    if (!isObj(record)) continue;
    const errorStatuses = [record, record.error].filter(isObj);
    const failed = failedCommand || record.is_error === true || record.type === "error" || record.status === "ERROR" ||
      errorStatuses.some(e => e.status === 503 || credentialRejection(e, false));
    const errors = failed && Array.isArray(record.errors) ? [record.error, ...record.errors] : [record.error];
    const fields = errors.map(error => isObj(error) ? error.message : error);
    if (failed) {
      fields.push(record.message, record.detail);
      // The direct Claude cache also reports diagnostic-only results when quota parsing fails.
      if (record.is_error !== false || outcome === "unreadable Claude quota") fields.push(record.result);
    }
    const statuses = [record, ...errors.filter(isObj)];
    const messages = fields.filter((field): field is string => typeof field === "string")
      .map(message => message.split("{", 1)[0]!);
    const outage = statuses.some(e => e.status === 503) || messages.some(m => SERVICE_OUTAGE.test(m));
    const denied = statuses.some(e => credentialRejection(e, outage));
    if (denied) return `${provider}: usage request rejected authentication`;
    for (const message of messages) {
      const reason = matchAuthInPlain(message, outage);
      if (reason) return `${provider}: ${reason}`;
    }
  }
  return null;
}

export function usageCommandAuthError(provider: string, stdout: string): string | null {
  return commandOutputAuthError(provider, stdout, "success");
}

class MissingProviderBinary extends Error {}

// execFile gives us distinct channels. Keep that boundary for classification;
// its human-readable err.message can already contain a copy of stderr.
class UsageCommandFailure extends Error {
  readonly authError: string | null;

  constructor(provider: string, why: string, stdout: string, stderr: string) {
    super(`${why}\n${stdout}\n${stderr}`.trim());
    this.authError = commandOutputAuthError(provider, stderr, "failed") ?? commandOutputAuthError(provider, stdout, "failed");
  }
}

function runUsageCommand(provider: "claude" | "agy", args: string[], timeout: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(provider, args, { cwd: os.tmpdir(), timeout, maxBuffer: MAX_USAGE_OUTPUT_BYTES }, (err, stdout, stderr) => {
      if (!err) return resolve(stdout);
      if (err.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
        // execFile can return a prefix exactly maxBuffer bytes long.
        return reject(new Error(`${provider} /usage output exceeded ${MAX_USAGE_OUTPUT_BYTES} bytes`));
      }
      if (err.killed || err.signal) return reject(new Error(`${provider} /usage terminated before completion`));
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
        try {
          this.reading = parseClaudeUsage(out, Date.now());
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          this.reading = { windows: [], updatedAt: null, note: `Claude /usage unreadable: ${msg.slice(0, 200)}`, authError: commandOutputAuthError("claude", out, "unreadable Claude quota") };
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
