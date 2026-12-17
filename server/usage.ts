// Subscription usage per provider. Codex: the newest rate_limits event in recent rollouts.
// Claude: `claude -p "/usage"` (both windows), else the file the Claude status line script writes.
// Antigravity: `agy -p "/usage"`.
// Every reader fails open: an error becomes a note, never a throw.

import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AGY_AUTH_UNAVAILABLE } from "../shared/providerAuth.ts";
import type { ProviderUsage, UsageWindow } from "../shared/types.ts";

export const USAGE_STALE_MS = 2 * 3600_000;
const TAIL_BYTES = 256 * 1024;
const MAX_FILES = 5;
const MAX_USAGE_OUTPUT_BYTES = 4 * 1024 * 1024;
const AGY_LOGIN_FALLBACK = /^(?:Authentication required\. Please visit the URL to log in:|Error: authentication required\. Run 'antigravity' to log in, then retry\.)/m;

export const CODEX_SESSIONS_DIR = path.join(os.homedir(), ".codex", "sessions");
export const CLAUDE_USAGE_FILE = path.join(os.homedir(), ".config", "agent-manager", "usage", "claude.json");

const CLAUDE_MISSING_NOTE =
  "no reading yet: the Claude status line writes it while a Claude Code session runs (npm run skill:install)";

/** Main's sign-in phrases, shared with the pane-text helper in health.ts. */
export const AUTH_PATTERN =
  /not (?:logged|signed) in|please (?:log|sign) ?in|(?:log|sign) ?in (?:again|required|expired)|run \S*\/login|unauthori[sz]ed|\b401\b[^\n]{0,40}(?:unauthori|auth|token)|auth(?:entication)? (?:error|failed|expired)|token (?:has )?(?:expired|invalid)|(?:invalid|missing|expired|no) (?:api )?credentials|session expired/i;

const SERVICE_OUTAGE = /\b(?:503|unavailable|outage)\b/i;
const GENERIC_AUTH_LABEL = /\bauth(?:entication)? (?:errors?|failed)\b/gi;
const CREDENTIAL_DENIAL = /\b(?:invalid (?:api key|token)|(?:api key|credentials?|token|session) (?:(?:is|are|was|has been) )?(?:invalid|revoked|expired|denied))\b/i;

// Dates and time zones are free text between the expiry clause and its login hint.
const FUTURE_EXPIRY = /\b(?:log-?in|session|token|credentials?|subscription|auth(?:entication)?)\s+(?:(?:is|are|will)\s+)?(?:about\s+to\s+expire|expires?|expiring)\b/;
const LOGIN_HINT = /\b(?:please\s+)?run\s+["'`]?\/login["'`]?(?:(\s+to\s+renew\b)|(?=[ \t]*(?:$|[\r\n.,;:!?·–—)])))/;
const EXPIRY_OR_HINT = new RegExp(`(${FUTURE_EXPIRY.source})|${LOGIN_HINT.source}`, "gi");

// Mask balanced log context before scanning the surrounding diagnostics. Keep
// nested spans if their outer record is clipped; only the opener's line is
// discarded for a clipped record, so a later independent denial can survive.
function diagnosticText(text: string): string {
  const tokens = /"(?:\\.|[^"\\\r\n])*"?|[[\]{}]/g;
  // At an open delimiter, store its parent's index until the matching close
  // supplies the end of its span. Even a deeply clipped 4 MiB record stays bounded.
  const spanEnd = new Int32Array(text.length);
  let open = -1;
  for (const token of text.matchAll(tokens)) {
    const mark = token[0];
    if (mark === "{" || mark === "[") {
      spanEnd[token.index] = open;
      open = token.index;
    } else if (mark === "}" || mark === "]") {
      if (open >= 0 && text[open] === (mark === "}" ? "{" : "[")) {
        const parent = spanEnd[open]!;
        spanEnd[open] = token.index + 1;
        open = parent;
      } else {
        open = -1;
      }
    }
  }
  let plain = "";
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const end = spanEnd[i]!;
    if (end <= i) continue;
    plain += text.slice(start, i) + (text.slice(i, end).includes("\n") ? "\n" : " ");
    start = end;
    i = end - 1;
  }
  plain += text.slice(start);
  return plain.split(/\r?\n/).map(raw => {
    const line = raw.trimStart();
    for (const token of line.matchAll(tokens)) {
      if (token[0] === "{" || token[0] === "[") return line.slice(0, token.index);
      if (token.index === 0 && token[0].startsWith('"') && line.slice(token[0].length).trimStart().startsWith(":")) return "";
    }
    return line;
  }).join("\n");
}

function diagnosticReason(provider: string, text: string, outage: boolean, acceptStatus = false): string | null {
  let expiryEnd: number | undefined;
  const filtered = text.replace(EXPIRY_OR_HINT, (match: string, future: string, renewal: string, at: number) => {
    if (future) {
      expiryEnd = at + match.length;
      return match;
    }
    const gap = expiryEnd === undefined ? undefined : text.slice(expiryEnd, at);
    expiryEnd = undefined;
    // A bare login command on a separate diagnostic line retains its ordinary meaning.
    const attached = gap !== undefined && (!gap.includes("\n") || /\n[ \t]*·[ \t]*$/.test(gap)) &&
      (SERVICE_OUTAGE.test(gap) || !/(?:^|[.,;·!?])[ \t]*(?:(?:HTTP|API)\s+)?(?:Error|401)\s*:/im.test(gap));
    return renewal || attached ? "" : match;
  });
  const line = filtered.split("\n").map(raw => raw.trim()).find(line =>
    AUTH_PATTERN.test(outage || SERVICE_OUTAGE.test(line) ? line.replace(GENERIC_AUTH_LABEL, "") : line) || CREDENTIAL_DENIAL.test(line) ||
    (acceptStatus && /\b(?:HTTP\s+|API Error:\s*|status\s+)401\b/i.test(line)));
  return line ? `${provider}: ${line.slice(0, 120)}` : null;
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
const MAX_DIR_LIST_CACHE = 512;
const dirListCache = new Map<string, { sig: string; names: string[] }>();

function sortedNames(dir: string, pattern: RegExp): string[] {
  const cacheKey = `${dir}\0${pattern.source}`;
  try {
    const st = fs.statSync(dir);
    const sig = `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
    const hit = dirListCache.get(cacheKey);
    if (hit && hit.sig === sig) return hit.names;
    const names = fs
      .readdirSync(dir)
      .filter((n) => pattern.test(n))
      .sort()
      .reverse();
    if (dirListCache.has(cacheKey)) dirListCache.delete(cacheKey);
    dirListCache.set(cacheKey, { sig, names });
    if (dirListCache.size > MAX_DIR_LIST_CACHE) {
      const oldest = dirListCache.keys().next().value;
      if (oldest !== undefined) dirListCache.delete(oldest);
    }
    return names;
  } catch {
    dirListCache.delete(cacheKey);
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

/** Keep the first reading on ties, so file mtime and line order break ties in that order. */
function newerCodexReading(reading: CodexReading, previous: CodexReading | null): boolean {
  return previous === null || (reading.at !== null && (previous.at === null || reading.at > previous.at));
}

function parseCodexFile(file: string): CodexReading | null {
  const lines = readTail(file).split("\n");
  let latest: CodexReading | null = null;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (!line.includes('"rate_limits"')) continue;
    try {
      const ev: unknown = JSON.parse(line);
      const payload = isObj(ev) ? ev.payload : null;
      const rl = isObj(payload) ? payload.rate_limits : null;
      if (!isObj(rl)) continue;
      const ts = isObj(ev) && typeof ev.timestamp === "string" ? Date.parse(ev.timestamp) : NaN;
      const at = Number.isFinite(ts) ? ts : null;
      const windows = [codexWindow("primary", rl.primary), codexWindow("secondary", rl.secondary)].filter((w): w is UsageWindow => w !== null);
      const reading = { plan: typeof rl.plan_type === "string" ? rl.plan_type : null, windows, at };
      if (newerCodexReading(reading, latest)) latest = reading;
    } catch {
      // partial or malformed line: try the previous one
    }
  }
  return latest;
}

export function readCodexUsage(dir: string = CODEX_SESSIONS_DIR, now: number = Date.now()): ProviderUsage {
  try {
    const files = newestRollouts(dir);
    if (files.length === 0) return build("codex", null, [], null, now, `no Codex session files in ${dir}`);
    let latest: { reading: CodexReading; mtime: number } | null = null;
    let readError: { cause: unknown } | null = null;
    for (const { file, mtime } of files) {
      const key = `${file}@${mtime}`;
      let r = codexCache.get(key);
      if (r === undefined) {
        try {
          r = parseCodexFile(file);
        } catch (cause) {
          readError ??= { cause };
          continue;
        }
        codexCache.set(key, r);
        if (codexCache.size > 50) codexCache.delete(codexCache.keys().next().value!);
      }
      if (r && newerCodexReading(r, latest?.reading ?? null)) latest = { reading: r, mtime };
    }
    if (latest) {
      const { reading, mtime } = latest;
      return build("codex", reading.plan, reading.windows, reading.at ?? mtime, now,
        reading.windows.length === 0 ? "Codex reported no rate-limit window" : null);
    }
    if (readError) throw readError.cause;
    return build("codex", null, [], null, now, "no rate_limits in the newest Codex session files");
  } catch (err) {
    return build("codex", null, [], null, now, `Codex usage unreadable: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// ---------- Claude ----------

interface CachedClaudeUsage {
  sig: string;
  windows: UsageWindow[];
  updatedAt: number | null;
}

const MAX_CLAUDE_USAGE_CACHE = 16;
const claudeUsageFileCache = new Map<string, CachedClaudeUsage>();

export function readClaudeUsage(file: string = CLAUDE_USAGE_FILE, now: number = Date.now()): ProviderUsage {
  let stBefore: fs.Stats;
  try {
    stBefore = fs.statSync(file);
  } catch (err) {
    claudeUsageFileCache.delete(file);
    const missing = (err as NodeJS.ErrnoException).code === "ENOENT";
    return build("claude", null, [], null, now, missing ? CLAUDE_MISSING_NOTE : `Claude usage unreadable: ${err instanceof Error ? err.message : String(err)}`);
  }
  const sigBefore = `${stBefore.dev}:${stBefore.ino}:${stBefore.size}:${stBefore.mtimeMs}:${stBefore.ctimeMs}`;
  const hit = claudeUsageFileCache.get(file);
  if (hit && hit.sig === sigBefore) {
    return build(
      "claude",
      null,
      hit.windows.map((w) => ({ ...w })),
      hit.updatedAt,
      now,
      hit.windows.length === 0 ? "the status line reported no rate-limit window (plan without limits, or no response yet)" : null,
    );
  }

  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    claudeUsageFileCache.delete(file);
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
    try {
      const stAfter = fs.statSync(file);
      const sigAfter = `${stAfter.dev}:${stAfter.ino}:${stAfter.size}:${stAfter.mtimeMs}:${stAfter.ctimeMs}`;
      if (sigAfter === sigBefore) {
        if (claudeUsageFileCache.has(file)) claudeUsageFileCache.delete(file);
        claudeUsageFileCache.set(file, { sig: sigBefore, windows, updatedAt: at });
        if (claudeUsageFileCache.size > MAX_CLAUDE_USAGE_CACHE) {
          const oldest = claudeUsageFileCache.keys().next().value;
          if (oldest !== undefined) claudeUsageFileCache.delete(oldest);
        }
      }
    } catch {
      // Best-effort cache population only.
    }
    return build("claude", null, windows, at, now, windows.length === 0 ? "the status line reported no rate-limit window (plan without limits, or no response yet)" : null);
  } catch (err) {
    claudeUsageFileCache.delete(file);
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
  silentAuthFailed?: boolean;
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
  // Elapsed progress is optional and independent of the reset phrase.
  const lines: [RegExp, string, number][] = [
    [/^Current session:\s*([\d.]+)% used(?:\s*·\s*(?:\d+h(?:\s*\d+m)?|\d+m) of 5h)?(?:\s*·\s*resets[^\S\r\n]+(.+))?$/m, "five_hour", 300],
    [/^Current week \(all models\):\s*([\d.]+)% used(?:\s*·\s*day \d+ of 7)?(?:\s*·\s*resets[^\S\r\n]+(.+))?$/m, "seven_day", 10080],
  ];
  for (const [re, name, minutes] of lines) {
    const m = re.exec(result);
    if (!m) continue;
    windows.push({ name, usedPercent: Number(m[1]), resetsAt: m[2] ? parseResetPhrase(m[2], now) : null, windowMinutes: minutes });
  }
  if (windows.length === 0) throw new Error(`no usage lines in the /usage output: ${result.slice(0, 160)}`);
  return { windows, updatedAt: now, note: null, authError: null };
}

// #104 accepts a typed provider error, its message, or the result of a failed
// response. A successful report may quote exactly the same words.
type CommandOutcome = "success" | "failed" | "unreadable Claude quota";

function commandOutputAuthError(provider: string, output: string, outcome: CommandOutcome): string | null {
  if (Buffer.byteLength(output, "utf8") > MAX_USAGE_OUTPUT_BYTES) return null;
  let result: unknown;
  try {
    result = JSON.parse(output);
  } catch {
    result = output;
  }
  if (typeof result === "string" && outcome === "failed") {
    const text = diagnosticText(result);
    return diagnosticReason(provider, text, false, true);
  }
  if (!isObj(result)) return null;
  const error = result.error;
  const statusOutage = result.status === 503 || (isObj(error) && error.status === 503);
  const failedResponse = result.status === "ERROR" || result.is_error === true || result.type === "error" ||
    ((outcome === "failed" || statusOutage) && result.is_error !== false);
  // Only a failed response can supply its own primary message. If it provides
  // a nested error, use that error's diagnostic instead.
  const envelopeMessage = failedResponse && result.status !== "SUCCESS" ? result.message : undefined;
  const message = isObj(error) ? error.message : error ?? envelopeMessage;
  const errorText = typeof message === "string" ? diagnosticText(message) : "";
  const failedResult = result.status !== "SUCCESS" && (failedResponse || outcome === "unreadable Claude quota");
  const resultText = failedResult && typeof result.result === "string" ? diagnosticText(result.result) : "";
  // A primary service failure can explain a generic fallback result. A quota
  // note in the fallback cannot override the provider's primary rejection.
  const primaryDetail = errorText.trim().replace(/^(?:(?:auth(?:entication)? (?:error|failed)|(?:api |http )?error):[ \t]*)+/i, "");
  const primaryOutage = statusOutage || /^(?:(?:HTTP )?503\b|(?:authentication(?: service)?|service) (?:unavailable|outage)\b)/i.test(primaryDetail);
  if (result.status === 401 ||
      (isObj(error) && (error.status === 401 || error.code === "unauthorized" || (!primaryOutage && error.type === "authentication_error")))) {
    return `${provider}: usage request rejected authentication`;
  }
  return diagnosticReason(provider, errorText, statusOutage, true) ?? diagnosticReason(provider, resultText, primaryOutage);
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

class AgySilentAuthFailure extends Error {
  readonly authError: string | null;

  constructor(stdout: string, stderr: string) {
    super("silent Antigravity sign-in could not complete");
    const withoutFallback = (output: string) => output
      .replace(AGY_LOGIN_FALLBACK, "")
      .replace(/authentication failed or timed out/gi, "silent sign-in unavailable")
      .replace(/https?:\/\/[^\s"'<>]+/gi, "(URL omitted)");
    this.authError = commandOutputAuthError("agy", withoutFallback(stderr), "failed") ??
      commandOutputAuthError("agy", withoutFallback(stdout), "failed");
  }
}

function runUsageCommand(provider: "claude" | "agy", args: string[], timeout: number): Promise<string> {
  const env = provider === "agy" ? {
    ...process.env,
    // Antigravity invokes macOS `open` even in print mode. Block it in this
    // process tree while leaving the CLI's normal Keychain lookup available.
    PATH: [fileURLToPath(new URL("./agy-usage-bin/", import.meta.url)), process.env.PATH || "/usr/bin:/bin"].join(path.delimiter),
  } : process.env;
  return new Promise((resolve, reject) => {
    const child = execFile(provider, args, { cwd: os.tmpdir(), env, timeout, maxBuffer: MAX_USAGE_OUTPUT_BYTES }, (err, stdout, stderr) => {
      if (!err) return resolve(stdout);
      if (err.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
        // execFile can return a prefix exactly maxBuffer bytes long.
        return reject(new Error(`${provider} /usage output exceeded ${MAX_USAGE_OUTPUT_BYTES} bytes`));
      }
      // Keep independently attributable denials even if the CLI also prints its
      // interactive fallback. The fallback itself can follow a network failure.
      if (provider === "agy" && AGY_LOGIN_FALLBACK.test(stderr)) {
        return reject(new AgySilentAuthFailure(stdout, stderr));
      }
      if (err.killed || err.signal) return reject(new Error(`${provider} /usage terminated before completion`));
      if (err.code === "ENOENT") return reject(new MissingProviderBinary(`the ${provider} binary was not found`));
      reject(new UsageCommandFailure(provider, err.message, stdout, stderr));
    });
    if (provider === "agy") child.stdin?.end();
  });
}

function failedCommandReason(provider: string, err: unknown, message: string): string | null {
  if (err instanceof Error && "authError" in err) return typeof err.authError === "string" ? err.authError : null;
  return authErrorOf(provider, message);
}

/** No shell, saved session, MCP servers or user settings. */
export function runClaudeUsage(): Promise<string> {
  return runUsageCommand("claude", ["-p", "/usage", "--output-format", "json", "--no-session-persistence", "--strict-mcp-config", "--setting-sources", ""], CLAUDE_TIMEOUT_MS);
}

export class ClaudeUsageCache {
  private unreadableOutcome: CommandOutcome = "unreadable Claude quota";

  // The direct quota display retains its legacy result-text fallback. Dispatch
  // requires attributable command evidence even when the quota is unreadable.
  static verified(run: () => Promise<string>): ClaudeUsageCache {
    const cache = new ClaudeUsageCache(run);
    cache.unreadableOutcome = "success";
    return cache;
  }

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
          this.reading.authError = usageCommandAuthError("claude", out);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          this.reading = { windows: [], updatedAt: null, note: `Claude /usage unreadable: ${msg.slice(0, 200)}`, authError: commandOutputAuthError("claude", out, this.unreadableOutcome) };
        }
      })
      .catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        this.reading = { binaryMissing: err instanceof MissingProviderBinary, windows: [], updatedAt: null, note: `Claude /usage unavailable: ${msg.split("\n")[0]!.slice(0, 200)}`, authError: failedCommandReason("claude", err, msg) };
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
  if (live && live.windows.length > 0) return build("claude", null, live.windows, live.updatedAt, now, null, live.authError);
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

  // Route away from failed silent sign-in even when the CLI cannot identify a
  // credential problem. The direct quota reader still conveys the available evidence.
  get verifiedAuthError(): string | null {
    return this.reading?.authError ?? (this.reading?.silentAuthFailed ? AGY_AUTH_UNAVAILABLE : null);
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
          this.reading.authError = usageCommandAuthError("agy", out);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          this.reading = { windows: [], updatedAt: null, note: `Antigravity usage unreadable: ${msg.slice(0, 200)}`, authError: usageCommandAuthError("agy", out) };
        }
      })
      .catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        this.reading = {
          binaryMissing: err instanceof MissingProviderBinary,
          silentAuthFailed: err instanceof AgySilentAuthFailure,
          windows: [],
          updatedAt: null,
          note: `Antigravity usage unavailable: ${msg.split("\n")[0]!.slice(0, 200)}`,
          authError: failedCommandReason("agy", err, msg),
        };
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
