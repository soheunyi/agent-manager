import { execFile, spawn } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import { createInterface } from "node:readline";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { homedir } from "node:os";
import { promisify } from "node:util";
import type { HerdrAgent, HerdrProcessInfo } from "../herdr.ts";

// The interactive CLI does not expose a session ID before its first turn.
// ACP creates an empty native conversation without sending a brief or granting tools.
export function prepareAgySession(cwd: string, run = spawn) {
  return session(cwd,run);
}

async function session(cwd: string, run: typeof spawn, load?: {id:string; update:ReturnType<typeof nativeAgyReport>["update"]}): Promise<string> {
  if (!isAbsolute(cwd)) throw Error("Missing Antigravity project");
  const child = run("agy", ["acp"], { cwd, stdio: ["pipe","pipe","ignore"] });
  const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
  const lines = createInterface({ input: child.stdout });
  const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
  const send = (id: number, method: string, params: object) =>
    child.stdin.write(JSON.stringify({ jsonrpc:"2.0", id, method, params }) + "\n");
  child.on("error", () => lines.close());
  child.stdin.on("error", () => lines.close());
  try {
    send(1,"initialize",{protocolVersion:1, clientCapabilities:{}});
    let initialized = false;
    for await (const line of lines) {
      const msg = JSON.parse(line);
      if (msg.id === undefined) {
        if (load && msg.method==="session/update" && msg.params?.sessionId===load.id) load.update(msg.params.update);
        continue;
      }
      if (msg.jsonrpc !== "2.0" || msg.method || !msg.result || msg.error) break;
      if (!initialized && msg.id === 1 && msg.result.protocolVersion === 1) {
        initialized = true;
        if (load) send(2,"session/load",{cwd,mcpServers:[],sessionId:load.id});
        else send(2,"session/new",{cwd,mcpServers:[]});
      } else if (initialized && msg.id === 2) {
        // ACP load can acknowledge with {}. Replay events are already
        // filtered by the requested session. Reject conflicting IDs.
        if (typeof msg.result!=="object" || Array.isArray(msg.result)) break;
        if (load && !("sessionId" in msg.result)) return load.id;
        const id = msg.result.sessionId;
        if (typeof id === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) return id;
        break;
      } else break;
    }
    throw Error("No verified Antigravity conversation");
  } finally {
    lines.close();
    child.stdin.end();
    await closed;
    clearTimeout(timer);
  }
}

// Herdr reports the native ID after the first turn. Until then, only the
// server's fresh ACP launch may use the CLI process and its open database.
// AGY CLI 1.5.8 runs as "antigravity"; 1.6.6 runs as "agy".
const AGY_PROCESS_NAMES = new Set(["antigravity", "agy"]);
const SAFE_CONVERSATION_ID = /^[A-Za-z0-9._-]+$/;
const LSOF_BIN = "/usr/sbin/lsof";
const LSOF_PID_TIMEOUT_MS = 2500;
const LSOF_LOCK_TIMEOUT_MS = 4000;
const LSOF_MAX_BUFFER = 4 * 1024 * 1024;

export interface AgyLaunchEvidenceContext {
  processName?: string;
  paneCwd?: string | null;
}

export interface OpenConversationDeps {
  homeDir?: string;
  runLsof?: (args: string[], timeoutMs: number) => Promise<string | null>;
}

interface PendingAgyLaunch {
  name: string;
  id: string;
  until: number;
  pid?: number;
  processName?: string;
  paneCwd?: string | null;
}

const pending = new Map<string, PendingAgyLaunch>();
export function trackAgyLaunch(pane:string,name:string,id:string) {
  pending.set(pane,{name,id,until:Date.now()+60_000});
}

function nativeRealpath(p: string): string {
  return typeof realpathSync.native === "function" ? realpathSync.native(p) : realpathSync(p);
}

function canonicalAbsolutePath(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || !isAbsolute(trimmed)) return null;
  let resolved: string;
  try {
    resolved = nativeRealpath(trimmed);
  } catch {
    resolved = resolve(trimmed);
  }
  return resolved.length > 1 ? resolved.replace(/\/+$/, "") : resolved;
}

function resolveRegularFileInDir(dir: string, filename: string): string | null {
  try {
    const dirStat = lstatSync(dir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return null;
    const realDir = nativeRealpath(dir);
    const candidate = join(dir, filename);
    const fileStat = lstatSync(candidate);
    if (fileStat.isSymbolicLink() || !fileStat.isFile()) return null;
    const realFile = nativeRealpath(candidate);
    if (dirname(realFile) !== realDir || basename(realFile) !== filename) return null;
    return realFile;
  } catch {
    return null;
  }
}

async function defaultRunLsof(args: string[], timeoutMs: number): Promise<string | null> {
  try {
    const { stdout } = await promisify(execFile)(LSOF_BIN, args, {
      timeout: timeoutMs,
      maxBuffer: LSOF_MAX_BUFFER,
      // Force UTF-8 so macOS lsof does not C-escape non-ASCII workspace/home paths
      // when the server inherits no LANG/LC_* locale (e.g. desktop-launched shells).
      env: { ...process.env, LC_ALL: "en_US.UTF-8", LANG: "en_US.UTF-8" },
    });
    return stdout;
  } catch {
    return null;
  }
}

function decodeLsofName(raw: string): string {
  if (!raw.includes("\\")) return raw;
  const chunks: Buffer[] = [];
  let segStart = 0;
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] !== "\\" || i + 1 >= raw.length) continue;
    const next = raw[i + 1];
    let byte: number | null = null;
    let advance = 1;
    if (next === "\\") byte = 0x5c;
    else if (next === "n") byte = 0x0a;
    else if (next === "r") byte = 0x0d;
    else if (next === "t") byte = 0x09;
    else if (next === "b") byte = 0x08;
    else if (next === "f") byte = 0x0c;
    else if (next === "x" && i + 3 < raw.length && /^[0-9a-fA-F]{2}$/.test(raw.slice(i + 2, i + 4))) {
      byte = Number.parseInt(raw.slice(i + 2, i + 4), 16);
      advance = 3;
    }
    if (byte === null) continue;
    if (i > segStart) chunks.push(Buffer.from(raw.slice(segStart, i), "utf8"));
    chunks.push(Buffer.from([byte]));
    i += advance;
    segStart = i + 1;
  }
  if (segStart < raw.length) chunks.push(Buffer.from(raw.slice(segStart), "utf8"));
  return Buffer.concat(chunks).toString("utf8");
}

function parsePidOpenSnapshot(stdout: string, expectedPid: number) {
  let currentPid: number | null = null;
  let currentFd: string | null = null;
  let cwd: string | null = null;
  const openFiles = new Set<string>();
  for (const rawLine of stdout.split(/\r?\n/)) {
    if (!rawLine) continue;
    const tag = rawLine[0];
    const value = rawLine.slice(1);
    if (tag === "p") {
      const parsed = Number(value);
      currentPid = Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
      currentFd = null;
    } else if (tag === "f") {
      currentFd = value;
    } else if (tag === "n" && currentPid === expectedPid && currentFd !== null) {
      const decoded = decodeLsofName(value);
      if (currentFd === "cwd") cwd = decoded;
      else if (/^\d+$/.test(currentFd)) openFiles.add(decoded);
    }
  }
  return { cwd, openFiles };
}

function parsePathHolderPids(stdout: string, targetPath: string): Set<number> {
  let currentPid: number | null = null;
  const pids = new Set<number>();
  for (const rawLine of stdout.split(/\r?\n/)) {
    if (!rawLine) continue;
    const tag = rawLine[0];
    const value = rawLine.slice(1);
    if (tag === "p") {
      const parsed = Number(value);
      currentPid = Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
    } else if (tag === "n" && currentPid !== null && decodeLsofName(value) === targetPath) {
      pids.add(currentPid);
    }
  }
  return pids;
}

export async function verifyOpenConversation(
  pid: number,
  id: string,
  context: AgyLaunchEvidenceContext = {},
  deps: OpenConversationDeps = {},
): Promise<boolean> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  if (!id || id === "." || id === ".." || !SAFE_CONVERSATION_ID.test(id)) return false;

  const home = deps.homeDir ?? homedir();
  const cliDir = join(home, ".gemini", "antigravity-cli");
  const realDb = resolveRegularFileInDir(join(cliDir, "conversations"), id + ".db");
  if (!realDb) return false;

  const runLsof = deps.runLsof ?? defaultRunLsof;
  const pidStdout = await runLsof(["-nP", "-p", String(pid), "-Ffn"], LSOF_PID_TIMEOUT_MS);
  if (pidStdout === null) return false;
  const snapshot = parsePidOpenSnapshot(pidStdout, pid);

  const expectedCwd = context.paneCwd ? canonicalAbsolutePath(context.paneCwd) : null;
  if (context.paneCwd && !expectedCwd) return false;
  const actualCwd = canonicalAbsolutePath(snapshot.cwd);

  if (snapshot.openFiles.has(realDb)) {
    if (expectedCwd && actualCwd !== expectedCwd) return false;
    return true;
  }

  // AGY 1.6.6 closes idle SQLite connections after 30s (SetConnMaxIdleTime) while keeping
  // presence/<id>.lock open. Only accept that fallback when the regular conversation DB
  // exists, the exact PID is the sole holder of the regular lock file, and its kernel cwd
  // matches the pane workspace.
  if (context.processName !== "agy" || !expectedCwd || actualCwd !== expectedCwd) return false;
  const realLock = resolveRegularFileInDir(join(cliDir, "presence"), id + ".lock");
  if (!realLock || !snapshot.openFiles.has(realLock)) return false;

  const holdersStdout = await runLsof(["-nP", "-Fpn", realLock], LSOF_LOCK_TIMEOUT_MS);
  if (holdersStdout === null) return false;
  const holders = parsePathHolderPids(holdersStdout, realLock);
  return holders.size === 1 && holders.has(pid);
}

function openConversation(pid:number,id:string,context?:AgyLaunchEvidenceContext) {
  return verifyOpenConversation(pid,id,context);
}

export async function withAgyLaunch(
  row:HerdrAgent,
  inspect:()=>Promise<HerdrProcessInfo|null>,
  opened:(pid:number,id:string,context?:AgyLaunchEvidenceContext)=>Promise<boolean>=openConversation,
) {
  const pane=row.pane_id;
  const pin=pending.get(pane);
  if (!pin) return row;
  if (row.agent_session?.value || row.agent!=="agy" || row.name!==pin.name ||
      (!pin.pid && Date.now()>=pin.until)) {
    pending.delete(pane);
    return row;
  }
  try {
    const info=await inspect();
    const procs=info?.foreground_processes?.filter(p=>AGY_PROCESS_NAMES.has(p.name));
    const proc=procs?.[0];
    if (info?.pane_id!==pane || procs?.length!==1 || !proc || proc.argv?.[1]!=="--conversation" ||
        proc.argv[2]!==pin.id || !Number.isSafeInteger(proc.pid) || proc.pid<=0) return row;
    const rawPaneCwd=typeof row.foreground_cwd==="string" && row.foreground_cwd.trim()!==""
      ? row.foreground_cwd
      : typeof row.cwd==="string" && row.cwd.trim()!==""
        ? row.cwd
        : null;
    const paneCwd=rawPaneCwd ? canonicalAbsolutePath(rawPaneCwd) : null;
    if (rawPaneCwd && !paneCwd) return row;
    const rawProcCwd=typeof proc.cwd==="string" && proc.cwd.trim()!=="" ? proc.cwd : null;
    const procCwd=rawProcCwd ? canonicalAbsolutePath(rawProcCwd) : null;
    if (rawProcCwd && !procCwd) return row;
    if (paneCwd && procCwd && paneCwd!==procCwd) return row;
    if (pin.paneCwd && paneCwd && pin.paneCwd!==paneCwd) return row;
    if (!pin.pid || Date.now()+15000>=pin.until) {
      if ((pin.pid && pin.pid!==proc.pid) || (pin.processName && pin.processName!==proc.name) ||
          !await opened(proc.pid,pin.id,{processName:proc.name,paneCwd})) return row;
      if (pending.get(pane)!==pin || (pin.pid && pin.pid!==proc.pid) ||
          (pin.processName && pin.processName!==proc.name) ||
          (pin.paneCwd && paneCwd && pin.paneCwd!==paneCwd)) return row;
      pin.until=Date.now()+60000;
    }
    if (pending.get(pane)!==pin || Date.now()>=pin.until || (pin.pid && pin.pid!==proc.pid) ||
        (pin.processName && pin.processName!==proc.name) ||
        (pin.paneCwd && paneCwd && pin.paneCwd!==paneCwd)) return row;
    pin.pid=proc.pid;
    pin.processName=proc.name;
    if (paneCwd) pin.paneCwd=paneCwd;
    // The registry still rejects inconsistent workspace or activity evidence.
    // A prepared CLI process alone must never override that rejection.
    return {...row,agent_session:{value:pin.id,source:"local:agy-launch"}};
  } catch { return row; }
}

// Narrow panes wrap the result ID and may omit the token separator. Read
// only the final assistant response to this attempt, never thoughts or tools.
export function nativeAgyReport(attempt: string) {
  const marker="First line AM-RESULT "+attempt+" followed by";
  let suffix="", matched=false, inPrompt=false;
  let answer:string|null="";
  return {
    update(event:{sessionUpdate:string;content?:{type:string;text?:string}}) {
      const kind=event.sessionUpdate;
      const chunk=event.content?.type==="text" && typeof event.content.text==="string" ? event.content.text : "";
      if (kind==="user_message_chunk") {
        if (!inPrompt) { matched=false; suffix=""; }
        inPrompt=true;
        answer="";
        const text=suffix+chunk;
        matched ||= text.includes(marker);
        suffix=text.slice(1-marker.length);
      } else if (kind==="tool_call" || kind==="agent_thought_chunk") {
        inPrompt=false;
        answer="";
      } else if (kind==="agent_message_chunk") {
        inPrompt=false;
        if (answer!==null) answer=answer.length+chunk.length>32000 ? null : answer+chunk;
      }
    },
    result() {
      if (!/^att_[0-9a-f]{32}$/.test(attempt) || !matched || answer===null) return null;
      const lines=answer.trim().split(/\r?\n/);
      const first=lines.shift();
      if (lines.pop()!=="AM-END" || lines.some(line=>/AM-RESULT|AM-END/.test(line))) return null;
      const result=lines.join("\n").trim();
      if (!result || Buffer.byteLength(result)>32000) return null;
      if (first==="AM-RESULT "+attempt+" OK") return {status:"succeeded",result} as const;
      if (first==="AM-RESULT "+attempt+" FAILED") return {status:"failed",result} as const;
      return null;
    },
  };
}

export async function loadAgyReport(cwd:string,id:string,attempt:string) {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) return null;
  const reader=nativeAgyReport(attempt);
  const loaded=await session(cwd,spawn,{id,update:reader.update});
  return loaded===id ? reader.result() : null;
}
