// Profiles refresh() components (CPU + wall ms per reader, snapshot build, and serialization)
// on an isolated temp copy of the registry/transcripts DBs, and analyzes SSE capture files
// (frames, total vs steady-state bytes, and field-level diffs between consecutive frames).
// Read-only with respect to the live server and live databases.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import type { AgentView, Snapshot } from "../shared/types.ts";
import {
  DEFAULT_SOCKET,
  listAgents,
  listTabs,
  listWorkspaces,
} from "../server/herdr.ts";
import {
  collect,
  finalizeKeys,
  herdrAgentToView,
  stoppedHerdrView,
} from "../server/snapshot.ts";
import { readClaudeAppSessions } from "../server/sources/claudeApp.ts";
import { readCodexAppThreads } from "../server/sources/codexApp.ts";
import { readAgyAppConversations } from "../server/sources/agyApp.ts";
import { createAgyCliReader, enrichAgyCliViews } from "../server/sources/agyCli.ts";
import { readClaudeSubagents, subagentSessionIds } from "../server/sources/claudeSubagents.ts";
import { Registry, REGISTRY_FILE, applyRegistry } from "../server/registry.ts";
import { unavailableFollowed } from "../server/followed.ts";
import { readClaudeUsage, readCodexUsage } from "../server/usage.ts";
import {
  snapshotBroadcastSignature,
  snapshotForWire,
} from "../server/snapshotWire.ts";

export interface SseFrameRecord {
  index: number;
  bytes: number;
  payload: Record<string, unknown>;
}

export interface SseFrameDiff {
  frameIndex: number;
  bytes: number;
  triageOmitted: boolean;
  changedPaths: string[];
}

export interface SseAnalysis {
  totalFrames: number;
  totalBytes: number;
  initialBytes: number;
  steadyStateFrames: number;
  steadyStateBytes: number;
  agentCount: number | null;
  diffs: SseFrameDiff[];
}

/** Extracts `data: <json>` SSE frames and their wire byte sizes (including `data: ...\n\n`). */
export function parseSseFrames(raw: string): SseFrameRecord[] {
  const frames: SseFrameRecord[] = [];
  const lines = raw.split(/\r?\n/);
  for (const line of lines) {
    if (!line.startsWith("data: ")) continue;
    const jsonText = line.slice(6);
    try {
      const parsed = JSON.parse(jsonText) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      // Match SSE frame framing (`data: <json>\n\n`).
      const bytes = Buffer.byteLength(`${line}\n\n`, "utf8");
      frames.push({ index: frames.length, bytes, payload: parsed as Record<string, unknown> });
    } catch {
      // Ignore partial trailing frame cut off by --max-time.
    }
  }
  return frames;
}

/**
 * Collects changed leaf field paths between two JSON values.
 * Arrays of objects with a string `key`, `id`, `provider`, or `source` are matched by that
 * identifier so insertions/reorders do not mask individual field diffs.
 */
export function diffJsonValues(a: unknown, b: unknown, prefix = "", out: string[] = []): string[] {
  if (Object.is(a, b)) return out;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") {
    out.push(prefix || "$");
    return out;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    const keyField = arrayItemKeyField(a, b);
    if (keyField) {
      const mapA = new Map<string, Record<string, unknown>>();
      const mapB = new Map<string, Record<string, unknown>>();
      for (const item of a) {
        const rec = item as Record<string, unknown>;
        mapA.set(String(rec[keyField]), rec);
      }
      for (const item of b) {
        const rec = item as Record<string, unknown>;
        mapB.set(String(rec[keyField]), rec);
      }
      const keys = new Set([...mapA.keys(), ...mapB.keys()]);
      for (const k of keys) {
        const va = mapA.get(k);
        const vb = mapB.get(k);
        const childPrefix = `${prefix}[${k}]`;
        if (va === undefined || vb === undefined) out.push(childPrefix);
        else diffJsonValues(va, vb, childPrefix, out);
      }
      return out;
    }
    const maxLen = Math.max(a.length, b.length);
    for (let i = 0; i < maxLen; i++) {
      const childPrefix = `${prefix}[${i}]`;
      if (i >= a.length || i >= b.length) out.push(childPrefix);
      else diffJsonValues(a[i], b[i], childPrefix, out);
    }
    return out;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    out.push(prefix || "$");
    return out;
  }
  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  const keys = new Set([...Object.keys(objA), ...Object.keys(objB)]);
  for (const k of keys) {
    const childPrefix = prefix ? `${prefix}.${k}` : k;
    if (!(k in objA) || !(k in objB)) out.push(childPrefix);
    else diffJsonValues(objA[k], objB[k], childPrefix, out);
  }
  return out;
}

function arrayItemKeyField(a: unknown[], b: unknown[]): string | null {
  const sample = [...a, ...b];
  if (sample.length === 0) return null;
  for (const field of ["key", "id", "provider", "source"]) {
    const seenA = new Set<string>();
    const seenB = new Set<string>();
    let ok = true;
    for (const item of a) {
      if (!item || typeof item !== "object" || Array.isArray(item)) { ok = false; break; }
      const val = (item as Record<string, unknown>)[field];
      if (typeof val !== "string" || !val || seenA.has(val)) { ok = false; break; }
      seenA.add(val);
    }
    if (!ok) continue;
    for (const item of b) {
      if (!item || typeof item !== "object" || Array.isArray(item)) { ok = false; break; }
      const val = (item as Record<string, unknown>)[field];
      if (typeof val !== "string" || !val || seenB.has(val)) { ok = false; break; }
      seenB.add(val);
    }
    if (ok) return field;
  }
  return null;
}

/** Summarizes total vs steady-state bytes and field-level diffs across consecutive SSE frames. */
export function analyzeSseStream(raw: string): SseAnalysis {
  const frames = parseSseFrames(raw);
  const totalBytes = frames.reduce((sum, f) => sum + f.bytes, 0);
  const initialBytes = frames[0]?.bytes ?? 0;
  const steadyStateFrames = Math.max(0, frames.length - 1);
  const steadyStateBytes = Math.max(0, totalBytes - initialBytes);
  const firstAgents = frames[0]?.payload.agents;
  const agentCount = Array.isArray(firstAgents) ? firstAgents.length : null;
  const diffs: SseFrameDiff[] = [];
  for (let i = 1; i < frames.length; i++) {
    const prev = frames[i - 1]!.payload;
    const cur = frames[i]!.payload;
    const changedPaths = diffJsonValues(prev, cur);
    diffs.push({
      frameIndex: i,
      bytes: frames[i]!.bytes,
      triageOmitted: "triageOmitted" in cur,
      changedPaths,
    });
  }
  return {
    totalFrames: frames.length,
    totalBytes,
    initialBytes,
    steadyStateFrames,
    steadyStateBytes,
    agentCount,
    diffs,
  };
}

export interface PhaseTiming {
  calls: number;
  wallMs: number;
  cpuMs: number;
  maxWallMs: number;
  maxCpuMs: number;
}

export class PhaseProfiler {
  private readonly phases = new Map<string, PhaseTiming>();

  async measure<T>(name: string, fn: () => T | Promise<T>): Promise<T> {
    const cpuBefore = process.cpuUsage();
    const t0 = performance.now();
    try {
      return await fn();
    } finally {
      const wallMs = performance.now() - t0;
      const cpuDelta = process.cpuUsage(cpuBefore);
      const cpuMs = (cpuDelta.user + cpuDelta.system) / 1000;
      const cur = this.phases.get(name) ?? { calls: 0, wallMs: 0, cpuMs: 0, maxWallMs: 0, maxCpuMs: 0 };
      cur.calls += 1;
      cur.wallMs += wallMs;
      cur.cpuMs += cpuMs;
      if (wallMs > cur.maxWallMs) cur.maxWallMs = wallMs;
      if (cpuMs > cur.maxCpuMs) cur.maxCpuMs = cpuMs;
      this.phases.set(name, cur);
    }
  }

  summary(): Record<string, PhaseTiming & { avgWallMs: number; avgCpuMs: number }> {
    const out: Record<string, PhaseTiming & { avgWallMs: number; avgCpuMs: number }> = {};
    for (const [name, p] of this.phases.entries()) {
      out[name] = {
        ...p,
        avgWallMs: p.calls > 0 ? p.wallMs / p.calls : 0,
        avgCpuMs: p.calls > 0 ? p.cpuMs / p.calls : 0,
      };
    }
    return out;
  }
}

function copySqliteSnapshot(srcFile: string, dstFile: string): boolean {
  if (!fs.existsSync(srcFile)) return false;
  fs.copyFileSync(srcFile, dstFile);
  for (const suffix of ["-wal", "-shm"]) {
    const side = `${srcFile}${suffix}`;
    if (fs.existsSync(side)) fs.copyFileSync(side, `${dstFile}${suffix}`);
  }
  return true;
}

export interface RefreshProfileReport {
  durationSec: number;
  intervalSec: number;
  ticks: number;
  agentCount: number;
  lastFullBytes: number;
  lastSlimBytes: number;
  lastOmittedBytes: number;
  totalWallMs: number;
  totalCpuMs: number;
  cpuPctOfOneCore: number;
  phases: Record<string, PhaseTiming & { avgWallMs: number; avgCpuMs: number }>;
}

/**
 * Runs an isolated refresh() profile on a temporary copy of registry.db and transcripts.db.
 * Never mutates the live databases or live server.
 */
export async function profileRefreshLoop(opts: {
  durationSec: number;
  intervalSec: number;
  registrySource?: string;
}): Promise<RefreshProfileReport> {
  const maxAgeMs = Number(process.env.AM_MAX_AGE_HOURS ?? 24) * 3600 * 1000;
  const herdrSocket = process.env.AM_HERDR_SOCKET ?? DEFAULT_SOCKET;
  const srcReg = opts.registrySource ?? (process.env.AM_REGISTRY || REGISTRY_FILE);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "am-refresh-profile-"));
  const dstReg = path.join(tmpDir, "registry.db");
  const srcTranscripts = path.join(path.dirname(srcReg), "transcripts.db");
  const dstTranscripts = path.join(tmpDir, "transcripts.db");

  copySqliteSnapshot(srcReg, dstReg);
  copySqliteSnapshot(srcTranscripts, dstTranscripts);

  const registry = new Registry(dstReg);
  const agyCliReader = createAgyCliReader();
  const herdrFocusedAtByAgentKey = new Map<string, number>();
  const profiler = new PhaseProfiler();

  let ticks = 0;
  let agentCount = 0;
  let lastFullBytes = 0;
  let lastSlimBytes = 0;
  let lastOmittedBytes = 0;

  const loopStartWall = performance.now();
  const loopStartCpu = process.cpuUsage();

  try {
    const deadline = loopStartWall + opts.durationSec * 1000;
    const totalExpectedTicks = Math.max(1, Math.floor(opts.durationSec / opts.intervalSec));

    for (let tick = 0; tick < totalExpectedTicks; tick++) {
      const tickStart = performance.now();
      const now = Date.now();
      ticks++;

      const keep = await profiler.measure("registry.threadExternalIds", () => registry.threadExternalIds());
      const keepOf = (source: string): ReadonlySet<string> => keep.get(source) ?? new Set();

      const raw = await collect(
        {
          herdr: () =>
            profiler.measure("reader.herdr", async () => {
              const list = await listAgents(herdrSocket);
              return list.map(herdrAgentToView);
            }),
          "claude-app": () =>
            profiler.measure("reader.claude-app", () =>
              readClaudeAppSessions(now, maxAgeMs, undefined, keepOf("claude-app"), subagentSessionIds(keepOf("claude-subagent"))),
            ),
          "codex-app": () =>
            profiler.measure("reader.codex-app", () =>
              readCodexAppThreads(now, maxAgeMs, undefined, keepOf("codex-app")),
            ),
          "agy-app": () =>
            profiler.measure("reader.agy-app", () =>
              readAgyAppConversations(now, maxAgeMs, undefined, keepOf("agy-app")),
            ),
          "claude-subagent": (sofar) =>
            profiler.measure("reader.claude-subagent", () =>
              readClaudeSubagents(sofar, now, maxAgeMs, keepOf("claude-subagent")),
            ),
        },
        now,
      );

      let agents: AgentView[] = raw.agents;
      const health = [...raw.health];
      const herdrOk = raw.health.some((h) => h.source === "herdr" && h.ok);

      const { workstreams, ideas, ideaLinks, rootFindings, followedUnavailable, todoCounts, peerEdgeCounts, peerHeldExchanges } =
        await profiler.measure("build.registryReconcileAndQueries", () => {
          const rows = registry.reconcile(raw.agents, now, herdrOk, {
            verifyAgySession: (input) => agyCliReader.verify(input, now),
          });
          const liveIds = new Set([...rows.values()].map((r) => r.id));
          const stopped = registry.retainedStoppedHerdr(now - maxAgeMs, liveIds).map((r) => {
            const v = stoppedHerdrView(r);
            rows.set(v.key, r);
            return v;
          });
          const finalized = finalizeKeys([...raw.agents, ...stopped], rows);
          agents = applyRegistry(finalized.views, finalized.rows);
          agents = enrichAgyCliViews(agents, finalized.rows, (ids) => agyCliReader.read(ids, now));
          const tasks = registry.latestTasks();
          const agentIdeas = registry.agentIdeas();
          const ideaLabels = registry.agentIdeaLabels();
          const queued = registry.inboxCounts();
          agents = agents.map((a) => {
            const t = tasks.get(a.id);
            const ideaId = agentIdeas.get(a.id);
            const ideaLabel = ideaLabels.get(a.id);
            const q = queued.get(a.id);
            return t || ideaId || q
              ? {
                  ...a,
                  ...(t ? { task: { text: t.task, at: t.at, by: t.by } } : {}),
                  ...(ideaId ? { ideaId } : {}),
                  ...(ideaLabel ? { ideaLabel } : {}),
                  ...(q ? { queued: q } : {}),
                }
              : a;
          });
          const finds = registry.latestFindings();
          const findView = (f: { text: string; at: number; by: string } | undefined) => (f ? { text: f.text, at: f.at, by: f.by } : null);
          const ideasList = registry.listIdeas().map((i) => ({
            id: i.id,
            workstreamId: i.workstream_id,
            parentId: i.parent_id,
            name: i.name,
            description: i.description,
            status: i.status,
            pending: i.pending,
            latestFinding: findView(finds.get(i.id)),
            rationale: i.rationale ?? null,
            pendingReason: i.pending_reason ?? null,
            proposedBy: i.proposed_by,
            proposedAt: i.proposed_at ?? null,
            hasPlan: !!i.plan,
          }));
          const wsList = registry.listWorkstreams().map((w) => ({
            id: w.id,
            name: w.name,
            mainId: w.main_agent_id,
            threadIds: w.thread_ids,
            coordinatorId: w.coordinator_id ?? null,
            orchestratorId: w.coordinator_id ?? null,
          }));
          const linksList = registry.ideaLinks.listLinks();
          const roots = Object.fromEntries(wsList.flatMap((w) => (finds.has(w.id) ? [[w.id, findView(finds.get(w.id))!]] : [])));
          registry.rememberThreadTitles(agents);
          const unavail = unavailableFollowed(registry.threadRows(), new Set(agents.map((a) => a.id)), health);
          registry.recordStatuses(agents, now);
          const todos = registry.todos.workstreamSummaries();
          for (const a of agents) {
            if (a.source === "herdr" && a.herdr?.focused) herdrFocusedAtByAgentKey.set(a.key, now);
          }
          const peCounts = registry.peerMailbox.workstreamCounts();
          const peHeld = registry.peerMailbox.listHeldExchanges();
          return {
            workstreams: wsList,
            ideas: ideasList,
            ideaLinks: linksList,
            rootFindings: roots,
            followedUnavailable: unavail,
            todoCounts: todos,
            peerEdgeCounts: peCounts,
            peerHeldExchanges: peHeld,
          };
        });

      const triage = await profiler.measure("build.triageSnapshot", () => {
        try {
          return registry.transcripts.triageSnapshot(agents, { herdrFocusedAtByAgentKey, now });
        } catch {
          return undefined;
        }
      });

      const usage = await profiler.measure("reader.usageLocal", () => [
        readCodexUsage(undefined, now),
        readClaudeUsage(undefined, now),
      ]);

      if (herdrOk) {
        await profiler.measure("reader.herdrTabsAndSpaces", async () => {
          const tabs = await listTabs(null, herdrSocket).catch(() => []);
          if (tabs.some((t) => t.label === "workers")) {
            await listWorkspaces(herdrSocket).catch(() => []);
          }
        });
      }

      health.push({ source: "registry", ok: true, error: null, count: agents.length });
      const next: Snapshot = {
        generatedAt: now,
        agents,
        health,
        followedMissing: followedUnavailable.length,
        followedUnavailable,
        workstreams,
        ideas,
        ideaLinks,
        rootFindings,
        usage,
        todoCounts,
        ...(triage ? { triage } : {}),
        peerEdgeCounts,
        ...(peerHeldExchanges.length > 0 ? { peerHeldExchanges } : {}),
      };
      agentCount = agents.length;

      await profiler.measure("serialize.broadcastSignature", () => snapshotBroadcastSignature(next, null));
      await profiler.measure("serialize.wireFrames", () => {
        const fullStr = JSON.stringify(next);
        lastFullBytes = Buffer.byteLength(`data: ${fullStr}\n\n`, "utf8");
        const slim = snapshotForWire(next);
        const slimStr = JSON.stringify(slim);
        lastSlimBytes = Buffer.byteLength(`data: ${slimStr}\n\n`, "utf8");
        const { triage: t, ...rest } = slim;
        const omittedStr = JSON.stringify({
          ...rest,
          ...(t ? { triageOmitted: t.revision, triageLastIndexedAt: t.lastIndexedAt } : {}),
        });
        lastOmittedBytes = Buffer.byteLength(`data: ${omittedStr}\n\n`, "utf8");
      });

      if (tick + 1 < totalExpectedTicks) {
        const elapsed = performance.now() - tickStart;
        const waitMs = Math.max(0, Math.min(opts.intervalSec * 1000 - elapsed, deadline - performance.now()));
        if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
      }
    }
  } finally {
    registry.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  const totalWallMs = performance.now() - loopStartWall;
  const totalCpuDelta = process.cpuUsage(loopStartCpu);
  const totalCpuMs = (totalCpuDelta.user + totalCpuDelta.system) / 1000;

  return {
    durationSec: opts.durationSec,
    intervalSec: opts.intervalSec,
    ticks,
    agentCount,
    lastFullBytes,
    lastSlimBytes,
    lastOmittedBytes,
    totalWallMs,
    totalCpuMs,
    cpuPctOfOneCore: totalWallMs > 0 ? (totalCpuMs / totalWallMs) * 100 : 0,
    phases: profiler.summary(),
  };
}

function formatTable(report: RefreshProfileReport): string {
  const lines: string[] = [];
  lines.push(
    `Refresh profile: ${report.ticks} ticks over ${(report.totalWallMs / 1000).toFixed(1)}s` +
      ` | agents=${report.agentCount}` +
      ` | totalCPU=${report.totalCpuMs.toFixed(1)}ms (${report.cpuPctOfOneCore.toFixed(2)}% of 1 core)`,
  );
  lines.push(
    `Wire frame sizes: full=${report.lastFullBytes}B | slim=${report.lastSlimBytes}B | triageOmitted=${report.lastOmittedBytes}B`,
  );
  lines.push("");
  lines.push(
    `${"Phase".padEnd(36)} ${"Calls".padStart(5)} ${"CPU ms".padStart(9)} ${"Avg CPU".padStart(9)} ${"Wall ms".padStart(10)} ${"Avg Wall".padStart(10)} ${"Max CPU".padStart(9)}`,
  );
  const sorted = Object.entries(report.phases).sort((a, b) => b[1].cpuMs - a[1].cpuMs);
  for (const [name, p] of sorted) {
    lines.push(
      `${name.padEnd(36)} ${String(p.calls).padStart(5)} ${p.cpuMs.toFixed(1).padStart(9)} ${p.avgCpuMs.toFixed(2).padStart(9)} ${p.wallMs.toFixed(1).padStart(10)} ${p.avgWallMs.toFixed(2).padStart(10)} ${p.maxCpuMs.toFixed(1).padStart(9)}`,
    );
  }
  return lines.join("\n");
}

function formatSseAnalysis(analysis: SseAnalysis): string {
  const lines: string[] = [];
  lines.push(
    `SSE capture: ${analysis.totalFrames} frames | total=${analysis.totalBytes} bytes` +
      ` | initial=${analysis.initialBytes} bytes` +
      ` | steady-state=${analysis.steadyStateBytes} bytes (${analysis.steadyStateFrames} frames)` +
      (analysis.agentCount !== null ? ` | agents=${analysis.agentCount}` : ""),
  );
  for (const d of analysis.diffs) {
    const sample = d.changedPaths.slice(0, 12).join(", ");
    const more = d.changedPaths.length > 12 ? ` (+${d.changedPaths.length - 12} more)` : "";
    lines.push(
      `  frame #${d.frameIndex}: ${d.bytes}B${d.triageOmitted ? " [triageOmitted]" : " [triageFull]"} | ${d.changedPaths.length} changed: ${sample}${more}`,
    );
  }
  return lines.join("\n");
}

async function cli(): Promise<void> {
  const args = process.argv.slice(2);
  const mode = args[0] ?? "refresh";
  const asJson = args.includes("--json");

  if (mode === "sse") {
    const file = args[1];
    if (!file) {
      console.error("Usage: node scripts/profile-refresh.ts sse <capture-file> [--json]");
      process.exit(1);
    }
    const raw = fs.readFileSync(file, "utf8");
    const analysis = analyzeSseStream(raw);
    console.log(asJson ? JSON.stringify(analysis, null, 2) : formatSseAnalysis(analysis));
    return;
  }

  if (mode === "refresh") {
    const numFlag = (flag: string, fallback: number): number => {
      const i = args.indexOf(flag);
      if (i < 0 || i + 1 >= args.length) return fallback;
      const n = Number(args[i + 1]);
      return Number.isFinite(n) && n > 0 ? n : fallback;
    };
    const durationSec = numFlag("--duration", 60);
    const intervalSec = numFlag("--interval", 5);
    const report = await profileRefreshLoop({ durationSec, intervalSec });
    console.log(asJson ? JSON.stringify(report, null, 2) : formatTable(report));
    return;
  }

  console.error("Usage: node scripts/profile-refresh.ts <refresh|sse> [options]");
  process.exit(1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  cli().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
