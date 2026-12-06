import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseMetricsJsonl } from "../shared/experimentMetrics.ts";
import {
  EXPERIMENT_LOG_BOUNDS,
  type AgentView,
  type ExperimentLogMetricsResponse,
  type ExperimentLogTailResponse,
  type RemoteHostsConfig,
  type Snapshot,
  type WorkstreamExperimentLogsResponse,
  type WorkstreamView,
} from "../shared/types.ts";
import {
  ExperimentLogReader,
  truncateUtf8Line,
  validateLocalLogTarget,
  type RemoteLogTransport,
  type RemoteLogTransportReadRequest,
} from "../server/experimentLogReader.ts";
import { handleExperimentLogRoute, type ExperimentLogRouteContext } from "../server/experimentLogRoutes.ts";
import {
  isRemoteExperimentLogsEnabled,
  loadExperimentRootsConfig,
  parseExperimentRootsConfig,
  validateRelativeLogPath,
  type ExperimentRootsConfig,
} from "../server/experimentRootsConfig.ts";
import { Registry, RegistryError } from "../server/registry.ts";
import { FixtureStore } from "../web/src/fixtureMode.ts";
import { loadFixtureDataset } from "../web/src/fixtures/m1aFixtures.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix = "am-m4b-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors on already-removed test directories.
    }
  }
});

function makeAgent(id: string, title = "Main", source: AgentView["source"] = "claude-app"): AgentView {
  return {
    key: `${source}:${id}`,
    id,
    source,
    kind: "claude",
    title,
    status: "active",
    projects: ["/tmp/proj"],
    lastActivityAt: Date.now(),
    role: "user-interface",
    roleNote: "",
    parentKey: null,
    parentSource: null,
  };
}

async function startRouteServer(ctx: ExperimentLogRouteContext): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
}> {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const method = req.method ?? "GET";
    const handled = await handleExperimentLogRoute(ctx, req, res, url, method);
    if (!handled) {
      res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: "not found" }));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("unexpected server address");
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
}

function readJson(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
      } catch {
        reject(new RegistryError(400, "body must be JSON"));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}

describe("M4b additive schema, permissions, and atomic cleanup", () => {
  it("preserves existing registry.db tables/rows, 0600 permissions, and cleans up atomically on deleteIdea/deleteWorkstream", () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, "registry.db");
    const reg = new Registry(dbPath);
    const ws = reg.createWorkstream("Alpha", null, 1_000);
    const idea = reg.addIdea(ws.id, "Baseline", "desc", "user", false, 1_100);

    const src = reg.experimentLogs.registerSource(
      {
        workstreamId: ws.id,
        ideaId: idea.id,
        hostId: "local",
        rootId: "runs",
        relPath: "exp-1/train.log",
        kind: "text",
        label: "Baseline train",
        createdBy: "user",
      },
      1_200,
    );

    expect(src.sourceId).toMatch(/^[0-9a-f-]{36}$/);
    expect(src.ideaId).toBe(idea.id);
    expect(reg.experimentLogs.listForWorkstream(ws.id)).toHaveLength(1);

    // Permissions remain 0600 on registry.db
    const mode = fs.statSync(dbPath).mode & 0o777;
    expect(mode).toBe(0o600);

    // Deleting the idea atomically detaches idea_id without leaving a dangling reference
    reg.deleteIdea(idea.id);
    const afterIdeaDelete = reg.experimentLogs.getSource(src.sourceId);
    expect(afterIdeaDelete).not.toBeNull();
    expect(afterIdeaDelete!.ideaId).toBeNull();

    // Deleting the workstream atomically removes all its experiment_log_sources rows
    reg.deleteWorkstream(ws.id);
    expect(reg.experimentLogs.getSource(src.sourceId)).toBeNull();
    reg.close();
  });
});

describe("M4b constrained registration & path/fd safety", () => {
  it("rejects traversal, absolute paths, NUL bytes, and backslashes in relative log paths", () => {
    expect(validateRelativeLogPath("../secret.log").ok).toBe(false);
    expect(validateRelativeLogPath("a/../b.log").ok).toBe(false);
    expect(validateRelativeLogPath("./train.log").ok).toBe(false);
    expect(validateRelativeLogPath("/etc/passwd").ok).toBe(false);
    expect(validateRelativeLogPath("C:\\logs\\train.log").ok).toBe(false);
    expect(validateRelativeLogPath("run\\train.log").ok).toBe(false);
    expect(validateRelativeLogPath("run/train\0.log").ok).toBe(false);
    expect(validateRelativeLogPath("run//train.log").ok).toBe(false);
    expect(validateRelativeLogPath("run/train.log/").ok).toBe(false);

    const good = validateRelativeLogPath("run-01/sub/metrics.jsonl");
    expect(good.ok).toBe(true);
    if (good.ok) {
      expect(good.value).toBe("run-01/sub/metrics.jsonl");
      expect(good.segments).toEqual(["run-01", "sub", "metrics.jsonl"]);
    }
  });

  it("rejects unconfigured root, path traversal, symlink escape, FIFO/non-regular file, and cross-workstream actor", async () => {
    const dir = makeTempDir();
    const runRoot = path.join(dir, "runs");
    const outsideDir = path.join(dir, "outside");
    fs.mkdirSync(runRoot, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.mkdirSync(path.join(runRoot, "subdir"), { recursive: true });

    const validFile = path.join(runRoot, "ok.log");
    fs.writeFileSync(validFile, "step 1\n");

    const outsideSecret = path.join(outsideDir, "secret.txt");
    fs.writeFileSync(outsideSecret, "TOP_SECRET_OUTSIDE_ROOT\n");

    // Direct file symlink escaping root
    fs.symlinkSync(outsideSecret, path.join(runRoot, "escape-file.log"));
    // Intermediate directory symlink escaping root
    fs.symlinkSync(outsideDir, path.join(runRoot, "escape-dir"));
    // Dangling symlink escaping root
    fs.symlinkSync(path.join(outsideDir, "future.log"), path.join(runRoot, "dangling.log"));

    // FIFO (named pipe) inside root
    const fifoPath = path.join(runRoot, "pipe.log");
    execFileSync("mkfifo", [fifoPath]);

    const reg = new Registry(":memory:");
    const agentWs1 = makeAgent("11111111-1111-4111-8111-111111111111", "WS1 Main");
    const agentWs2 = makeAgent("22222222-2222-4222-8222-222222222222", "WS2 Main");
    const agentUnlinked = makeAgent("33333333-3333-4333-8333-333333333333", "Unlinked");
    const rows = reg.reconcile([agentWs1, agentWs2, agentUnlinked], 1_000, true);
    const id1 = rows.get(agentWs1.key)!.id;
    const id2 = rows.get(agentWs2.key)!.id;
    const id3 = rows.get(agentUnlinked.key)!.id;
    agentWs1.id = id1;
    agentWs2.id = id2;
    agentUnlinked.id = id3;

    const ws1 = reg.createWorkstream("WS1", id1, 1_000);
    const ws2 = reg.createWorkstream("WS2", id2, 1_000);

    const workstreams: WorkstreamView[] = [
      { id: ws1.id, name: ws1.name, mainId: id1, threadIds: [id1], orchestratorId: null },
      { id: ws2.id, name: ws2.name, mainId: id2, threadIds: [id2], orchestratorId: null },
    ];

    const rootsConfig: ExperimentRootsConfig = {
      roots: [
        {
          rootId: "local-runs",
          workstreamId: ws1.id,
          hostId: "local",
          path: runRoot,
          label: "Local runs",
          enabled: true,
        },
      ],
    };

    const reader = new ExperimentLogReader({
      getRootsConfig: () => rootsConfig,
      remoteEnabled: false,
    });

    const srv = await startRouteServer({
      registry: reg,
      reader,
      getRootsConfig: () => rootsConfig,
      getRemoteHostsConfig: () => null,
      getActorsContext: () => ({ agents: [agentWs1, agentWs2, agentUnlinked], workstreams }),
      sendJson,
      readJson,
    });

    try {
      const post = (wsId: string, payload: unknown) =>
        fetch(`${srv.baseUrl}/api/workstreams/${wsId}/experiment-logs`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
        });

      // 1. Unconfigured root rejected
      const rUnconf = await post(ws1.id, {
        hostId: "local",
        rootId: "unconfigured",
        relPath: "ok.log",
        kind: "text",
      });
      expect(rUnconf.status).toBe(403);

      // 2. Path traversal rejected
      const rTrav = await post(ws1.id, {
        hostId: "local",
        rootId: "local-runs",
        relPath: "../outside/secret.txt",
        kind: "text",
      });
      expect(rTrav.status).toBe(400);

      // 3. Direct file symlink escape rejected
      const rSymFile = await post(ws1.id, {
        hostId: "local",
        rootId: "local-runs",
        relPath: "escape-file.log",
        kind: "text",
      });
      expect(rSymFile.status).toBe(403);

      // 4. Intermediate directory symlink escape rejected
      const rSymDir = await post(ws1.id, {
        hostId: "local",
        rootId: "local-runs",
        relPath: "escape-dir/secret.txt",
        kind: "text",
      });
      expect(rSymDir.status).toBe(403);

      // 5. Dangling symlink rejected
      const rDangling = await post(ws1.id, {
        hostId: "local",
        rootId: "local-runs",
        relPath: "dangling.log",
        kind: "text",
      });
      expect(rDangling.status).toBe(403);

      // 6. FIFO (non-regular file) rejected without blocking
      const rFifo = await post(ws1.id, {
        hostId: "local",
        rootId: "local-runs",
        relPath: "pipe.log",
        kind: "text",
      });
      expect(rFifo.status).toBe(400);

      // 7. Directory (non-regular file) rejected
      const rDir = await post(ws1.id, {
        hostId: "local",
        rootId: "local-runs",
        relPath: "subdir",
        kind: "text",
      });
      expect(rDir.status).toBe(400);

      // 8. Cross-workstream actor rejected
      const rCrossActor = await post(ws1.id, {
        actor: id2,
        hostId: "local",
        rootId: "local-runs",
        relPath: "ok.log",
        kind: "text",
      });
      expect(rCrossActor.status).toBe(403);

      // 9. Unlinked actor rejected
      const rUnlinked = await post(ws1.id, {
        actor: id3,
        hostId: "local",
        rootId: "local-runs",
        relPath: "ok.log",
        kind: "text",
      });
      expect(rUnlinked.status).toBe(403);

      // 10. Unapproved remote host rejected
      const rBadHost = await post(ws1.id, {
        hostId: "unapproved-host",
        rootId: "local-runs",
        relPath: "ok.log",
        kind: "text",
      });
      expect(rBadHost.status).toBe(403);

      // 11. Valid same-workstream actor registration succeeds
      const rOk = await post(ws1.id, {
        actor: id1,
        hostId: "local",
        rootId: "local-runs",
        relPath: "ok.log",
        kind: "text",
        label: "Valid log",
      });
      expect(rOk.status).toBe(201);
      const created = (await rOk.json()) as { source: { sourceId: string; createdBy: string } };
      expect(created.source.createdBy).toBe(id1);

      // Cross-workstream actor also blocked from reading tail or deleting
      const rCrossTail = await fetch(
        `${srv.baseUrl}/api/experiment-logs/${created.source.sourceId}/tail?actor=${encodeURIComponent(id2)}`,
      );
      expect(rCrossTail.status).toBe(403);

      const rCrossDelete = await fetch(
        `${srv.baseUrl}/api/experiment-logs/${created.source.sourceId}?actor=${encodeURIComponent(id2)}`,
        { method: "DELETE" },
      );
      expect(rCrossDelete.status).toBe(403);
    } finally {
      await srv.close();
      reg.close();
    }
  });

  it("parses experiment-roots.json safely and rejects '/' root", () => {
    const dir = makeTempDir();
    const cfgFile = path.join(dir, "experiment-roots.json");
    fs.writeFileSync(
      cfgFile,
      JSON.stringify({
        roots: [
          { rootId: "bad-slash", workstreamId: "ws-1", hostId: "local", path: "/" },
          { rootId: "bad-rel", workstreamId: "ws-1", hostId: "local", path: "relative/path" },
          { rootId: "good-root", workstreamId: "ws-1", hostId: "local", path: "/tmp/exp-runs", label: "Exp Runs" },
        ],
      }),
    );
    const loaded = loadExperimentRootsConfig(cfgFile);
    expect(loaded.configured).toBe(true);
    expect(loaded.config.roots).toHaveLength(1);
    expect(loaded.config.roots[0]!.rootId).toBe("good-root");
    expect(loaded.error).toContain("bad-slash");

    const parsedInvalid = parseExperimentRootsConfig("not-an-object");
    expect(parsedInvalid.config.roots).toEqual([]);
    expect(parsedInvalid.error).toBeTruthy();
  });
});

describe("M4b safe bounded reading, caps, and rotation revalidation", () => {
  it("enforces byte cap, single-line UTF-8 cap, concurrent-stream cap, and duration budget", async () => {
    const dir = makeTempDir();
    const runRoot = path.join(dir, "runs");
    fs.mkdirSync(runRoot, { recursive: true });

    // Create > 64 KiB file with a very long line (> 8 KiB) at the end
    const prefixLines = Array.from({ length: 1200 }, (_, i) => `line-${String(i).padStart(4, "0")}-${"x".repeat(60)}`).join("\n") + "\n";
    const longEmojiLine = "🚀".repeat(3000) + "\n"; // 12,000 UTF-8 bytes (> 8 KiB)
    const logPath = path.join(runRoot, "big.log");
    fs.writeFileSync(logPath, prefixLines + longEmojiLine);

    const reg = new Registry(":memory:");
    const ws = reg.createWorkstream("Caps WS", null, 1_000);
    const src = reg.experimentLogs.registerSource(
      {
        workstreamId: ws.id,
        hostId: "local",
        rootId: "runs",
        relPath: "big.log",
        kind: "text",
        createdBy: "user",
      },
      1_000,
    );

    const rootsConfig: ExperimentRootsConfig = {
      roots: [{ rootId: "runs", workstreamId: ws.id, hostId: "local", path: runRoot, label: "Runs", enabled: true }],
    };

    const reader = new ExperimentLogReader({ getRootsConfig: () => rootsConfig });
    const tail = await reader.readTail(src, { bytes: 999_999 });
    expect(tail.status).toBe("ok");
    if (tail.status === "ok") {
      expect(tail.bytesRead).toBeLessThanOrEqual(EXPERIMENT_LOG_BOUNDS.maxReadBytes);
      expect(tail.truncatedStart).toBe(true);
      expect(tail.truncatedLines).toBeGreaterThanOrEqual(1);
      const lastLine = tail.lines[tail.lines.length - 1]!;
      expect(Buffer.byteLength(lastLine, "utf8")).toBeLessThanOrEqual(EXPERIMENT_LOG_BOUNDS.maxLineBytes);
      // Clean UTF-8 truncation: no U+FFFD replacement characters introduced
      expect(lastLine.includes("\uFFFD")).toBe(false);
    }

    // Verify truncateUtf8Line directly on 4-byte codepoints
    const trunc = truncateUtf8Line("🚀abc", 6);
    expect(trunc.truncated).toBe(true);
    expect(Buffer.byteLength(trunc.value, "utf8")).toBeLessThanOrEqual(6);
    expect(trunc.value).toBe("🚀ab");

    // Concurrent-stream cap (maxConcurrentReads: 2 -> 3rd concurrent read gets 429)
    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let entered = 0;
    let notifyTwoEntered!: () => void;
    const twoEntered = new Promise<void>((resolve) => {
      notifyTwoEntered = resolve;
    });
    const limitedReader = new ExperimentLogReader({
      getRootsConfig: () => rootsConfig,
      maxConcurrentReads: 2,
      onReadStartForTest: async () => {
        entered++;
        if (entered === 2) notifyTwoEntered();
        await gate;
      },
    });

    const p1 = limitedReader.readTail(src);
    const p2 = limitedReader.readTail(src);
    await twoEntered;
    await expect(limitedReader.readTail(src)).rejects.toMatchObject({ status: 429 });
    releaseFirst();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.status).toBe("ok");
    expect(r2.status).toBe("ok");
    expect(limitedReader.activeReadCount()).toBe(0);

    // Duration budget exceeded -> 504
    let tick = 10_000;
    const budgetReader = new ExperimentLogReader({
      getRootsConfig: () => rootsConfig,
      maxDurationMs: 50,
      now: () => {
        const cur = tick;
        tick += 100;
        return cur;
      },
    });
    await expect(budgetReader.readTail(src)).rejects.toMatchObject({ status: 504 });
    reg.close();
  });

  it("revalidates opened fd on every read and rotation (detects rotation, post-registration symlink swap, and FIFO swap)", async () => {
    const dir = makeTempDir();
    const runRoot = path.join(dir, "runs");
    const outsideDir = path.join(dir, "outside");
    fs.mkdirSync(runRoot, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    const logPath = path.join(runRoot, "train.log");
    fs.writeFileSync(logPath, "generation-1\n");
    const outsideFile = path.join(outsideDir, "secret.log");
    fs.writeFileSync(outsideFile, "SHOULD_NEVER_BE_READ\n");

    const reg = new Registry(":memory:");
    const ws = reg.createWorkstream("Rotate WS", null, 1_000);
    const src = reg.experimentLogs.registerSource(
      {
        workstreamId: ws.id,
        hostId: "local",
        rootId: "runs",
        relPath: "train.log",
        kind: "text",
        createdBy: "user",
      },
      1_000,
    );
    const rootsConfig: ExperimentRootsConfig = {
      roots: [{ rootId: "runs", workstreamId: ws.id, hostId: "local", path: runRoot, label: "Runs", enabled: true }],
    };
    const reader = new ExperimentLogReader({ getRootsConfig: () => rootsConfig });

    // Initial read
    const first = await reader.readTail(src);
    expect(first.status).toBe("ok");
    if (first.status !== "ok") throw new Error("expected ok");
    expect(first.text).toBe("generation-1");

    // Atomic rotation (rename old away, create brand new inode)
    fs.renameSync(logPath, path.join(runRoot, "train.log.1"));
    fs.writeFileSync(logPath, "generation-2\n");
    const second = await reader.readTail(src);
    expect(second.status).toBe("ok");
    if (second.status !== "ok") throw new Error("expected ok");
    expect(second.text).toBe("generation-2");
    expect(second.inode).not.toBe(first.inode);

    // Post-registration swap to symlink escaping root -> MUST be rejected with 403
    fs.unlinkSync(logPath);
    fs.symlinkSync(outsideFile, logPath);
    await expect(reader.readTail(src)).rejects.toMatchObject({ status: 403 });

    // Post-registration swap to FIFO -> MUST be rejected with 400 without blocking
    fs.unlinkSync(logPath);
    execFileSync("mkfifo", [logPath]);
    await expect(reader.readTail(src)).rejects.toMatchObject({ status: 400 });

    // Direct validation helper also rejects symlinked root
    const symlinkRoot = path.join(dir, "symlink-root");
    fs.symlinkSync(runRoot, symlinkRoot);
    expect(() => validateLocalLogTarget(symlinkRoot, "train.log.1", false)).toThrow(RegistryError);
    reg.close();
  });
});

describe("M4b structured metrics.jsonl contract", () => {
  it("ignores incomplete trailing lines without newline, deduplicates (runId, attempt, step), caps cardinality, and never infers completion from EOF", () => {
    const lines = [
      JSON.stringify({ runId: "r1", attempt: 1, step: 1, timestamp: 1000, metrics: { loss: 1.5, acc: 0.4 }, units: { loss: "nll" } }),
      // Duplicate (r1, 1, 1): last-write-wins deterministically
      JSON.stringify({ runId: "r1", attempt: 1, step: 1, timestamp: 1005, metrics: { loss: 1.2, acc: 0.5 }, units: { loss: "nll" } }),
      JSON.stringify({ runId: "r1", attempt: 1, step: 2, timestamp: 2000, metrics: { loss: 0.9, acc: 0.7 } }),
      "not-valid-json",
      // Valid JSON but missing newline at EOF -> MUST be ignored as partial trailing line!
      JSON.stringify({ runId: "r1", attempt: 1, step: 3, timestamp: 3000, metrics: { loss: 0.5 } }),
    ];
    // Join with '\n' WITHOUT trailing '\n' so step 3 is an incomplete trailing line.
    const rawWithoutTrailingNl = lines.join("\n");
    const parsed = parseMetricsJsonl(rawWithoutTrailingNl);

    expect(parsed.stats.ignoredPartialLines).toBe(1);
    expect(parsed.stats.malformedLines).toBe(1);
    expect(parsed.stats.deduplicatedCount).toBe(1);
    expect(parsed.points).toHaveLength(2);
    expect(parsed.points[0]!.step).toBe(1);
    expect(parsed.points[0]!.metrics.loss).toBe(1.2); // last-write-wins
    expect(parsed.points[1]!.step).toBe(2);
    expect(parsed.units.loss).toBe("nll");

    // NEVER infer completion from EOF / quiet stream!
    expect(parsed.terminalState.status).toBe("in_progress_or_unknown");
    expect(parsed.terminalState.inferredFromEof).toBe(false);
    expect(parsed.terminalState.terminalRecord).toBeNull();
    expect(parsed.runs[0]!.status).toBe("in_progress_or_unknown");
    expect(parsed.runs[0]!.inferredFromEof).toBe(false);

    // Once newline AND explicit terminal record arrive, status reflects explicit record
    const withTerminal =
      rawWithoutTrailingNl +
      "\n" +
      JSON.stringify({
        runId: "r1",
        attempt: 1,
        event: "completed",
        timestamp: 4000,
        step: 3,
        producer: "scheduler",
        reason: "reached target epochs",
      }) +
      "\n";
    const parsedComplete = parseMetricsJsonl(withTerminal);
    expect(parsedComplete.stats.ignoredPartialLines).toBe(0);
    expect(parsedComplete.points).toHaveLength(3);
    expect(parsedComplete.terminalState.status).toBe("completed");
    expect(parsedComplete.terminalState.inferredFromEof).toBe(false);
    expect(parsedComplete.terminalState.terminalRecord?.producer).toBe("scheduler");
    expect(parsedComplete.terminalState.terminalRecord?.reason).toBe("reached target epochs");
  });

  it("enforces metric-series key cardinality cap (32) and point count cap (500)", () => {
    const manyMetrics: Record<string, number> = {};
    for (let i = 0; i < 45; i++) {
      manyMetrics[`m_${String(i).padStart(2, "0")}`] = i;
    }
    const jsonlLines: string[] = [];
    for (let step = 1; step <= 520; step++) {
      jsonlLines.push(
        JSON.stringify({
          runId: "big-run",
          attempt: 0,
          step,
          timestamp: 10_000 + step,
          metrics: step === 1 ? manyMetrics : { m_00: step },
        }),
      );
    }
    // Include one point with all 45 keys at the tail so cardinality cap is hit inside the 500-point window
    jsonlLines.push(
      JSON.stringify({
        runId: "big-run",
        attempt: 0,
        step: 521,
        timestamp: 20_000,
        metrics: manyMetrics,
      }),
    );

    const parsed = parseMetricsJsonl(jsonlLines.join("\n") + "\n");
    expect(parsed.points).toHaveLength(EXPERIMENT_LOG_BOUNDS.maxMetricPoints);
    expect(parsed.stats.pointsTruncated).toBe(true);
    expect(parsed.stats.totalPointsBeforeCap).toBe(521);
    expect(parsed.points[0]!.step).toBe(22);
    expect(parsed.points[parsed.points.length - 1]!.step).toBe(521);

    expect(parsed.metricKeys).toHaveLength(EXPERIMENT_LOG_BOUNDS.maxMetricKeys);
    expect(parsed.stats.metricKeysTruncated).toBe(true);
    expect(parsed.stats.droppedMetricKeys).toBe(45 - EXPERIMENT_LOG_BOUNDS.maxMetricKeys);
  });

  it("supports failed and cancelled explicit terminal records and runId filtering", () => {
    const raw =
      [
        JSON.stringify({ runId: "run-a", attempt: 1, step: 1, timestamp: 100, metrics: { loss: 1.0 } }),
        JSON.stringify({ runId: "run-a", attempt: 1, event: "failed", timestamp: 200, reason: "OOM" }),
        JSON.stringify({ runId: "run-b", attempt: 1, step: 1, timestamp: 300, metrics: { loss: 0.8 } }),
        JSON.stringify({ runId: "run-b", attempt: 1, event: "cancelled", timestamp: 400, reason: "user stop" }),
      ].join("\n") + "\n";

    const onlyA = parseMetricsJsonl(raw, { runId: "run-a" });
    expect(onlyA.availableRunIds).toEqual(["run-a", "run-b"]);
    expect(onlyA.selectedRunId).toBe("run-a");
    expect(onlyA.points).toHaveLength(1);
    expect(onlyA.terminalState.status).toBe("failed");

    const onlyB = parseMetricsJsonl(raw, { runId: "run-b" });
    expect(onlyB.terminalState.status).toBe("cancelled");
  });
});

describe("M4b remote log reads disabled by default + verified fake structured transport", () => {
  it("keeps remote log reads disabled by default (returns unavailable) and requires verified structured SFTP transport when opted in", async () => {
    // Default env helper check
    expect(isRemoteExperimentLogsEnabled({})).toBe(false);
    expect(isRemoteExperimentLogsEnabled({ AM_REMOTE_LOGS_ENABLED: "0" })).toBe(false);
    expect(isRemoteExperimentLogsEnabled({ AM_REMOTE_LOGS_ENABLED: "1" })).toBe(true);

    const reg = new Registry(":memory:");
    const ws = reg.createWorkstream("Remote WS", null, 1_000);
    const src = reg.experimentLogs.registerSource(
      {
        workstreamId: ws.id,
        hostId: "gpu-cluster-1",
        rootId: "remote-runs",
        relPath: "job-7/metrics.jsonl",
        kind: "metrics_jsonl",
        createdBy: "user",
      },
      1_000,
    );

    const rootsConfig: ExperimentRootsConfig = {
      roots: [
        {
          rootId: "remote-runs",
          workstreamId: ws.id,
          hostId: "gpu-cluster-1",
          path: "/srv/experiments/ws1",
          label: "GPU cluster runs",
          enabled: true,
        },
      ],
    };
    const remoteHostsConfig: RemoteHostsConfig = {
      designatedHubId: null,
      monitorUnassociatedSavedMachines: false,
      polling: {
        intervalMs: 60_000,
        timeoutMs: 5_000,
        maxConcurrency: 2,
        baseBackoffMs: 5_000,
        maxBackoffMs: 60_000,
        jitterRatio: 0.1,
        staleAfterMs: 120_000,
      },
      hosts: [
        {
          machineId: "gpu-cluster-1",
          workstreamIds: [ws.id],
          monitor: true,
        },
      ],
    };

    const transportCalls: RemoteLogTransportReadRequest[] = [];
    const fakeSftpTransport: RemoteLogTransport = {
      protocol: "sftp",
      async readFileTail(req) {
        transportCalls.push(req);
        const body =
          JSON.stringify({ runId: "job-7", attempt: 1, step: 5, timestamp: 5_000, metrics: { loss: 0.42 } }) +
          "\n" +
          JSON.stringify({ runId: "job-7", attempt: 1, event: "completed", timestamp: 6_000 }) +
          "\n";
        const buf = Buffer.from(body, "utf8");
        return {
          data: buf,
          fileSize: buf.length,
          truncatedStart: false,
          mtimeMs: 6_000,
          inode: "remote-ino-7",
          transport: "sftp",
        };
      },
    };

    // 1. Default reader (remoteEnabled omitted -> false): MUST return unavailable and NEVER call transport
    const defaultReader = new ExperimentLogReader({
      getRootsConfig: () => rootsConfig,
      getRemoteHostsConfig: () => remoteHostsConfig,
      remoteTransport: fakeSftpTransport,
    });
    expect(defaultReader.remoteEnabled).toBe(false);
    const defaultTail = await defaultReader.readTail(src);
    expect(defaultTail.status).toBe("unavailable");
    if (defaultTail.status === "unavailable") {
      expect(defaultTail.remoteLogsEnabled).toBe(false);
      expect(defaultTail.reason).toContain("disabled by default");
    }
    const defaultMetrics = await defaultReader.readMetrics(src);
    expect(defaultMetrics.status).toBe("unavailable");
    expect(transportCalls).toHaveLength(0);

    // 2. Opted-in reader WITHOUT transport -> MUST return unavailable
    const noTransportReader = new ExperimentLogReader({
      getRootsConfig: () => rootsConfig,
      getRemoteHostsConfig: () => remoteHostsConfig,
      remoteEnabled: true,
      remoteTransport: null,
    });
    const noTransRes = await noTransportReader.readTail(src);
    expect(noTransRes.status).toBe("unavailable");
    if (noTransRes.status === "unavailable") {
      expect(noTransRes.reason).toContain("SFTP");
    }

    // 3. Opted-in reader WITH verified fake structured SFTP transport -> succeeds with structured args only
    const optedInReader = new ExperimentLogReader({
      getRootsConfig: () => rootsConfig,
      getRemoteHostsConfig: () => remoteHostsConfig,
      remoteEnabled: true,
      remoteTransport: fakeSftpTransport,
    });
    const metricsRes = await optedInReader.readMetrics(src);
    expect(metricsRes.status).toBe("ok");
    expect(transportCalls).toHaveLength(1);
    expect(transportCalls[0]).toEqual({
      hostId: "gpu-cluster-1",
      rootId: "remote-runs",
      rootPath: "/srv/experiments/ws1",
      relPath: "job-7/metrics.jsonl",
      maxBytes: EXPERIMENT_LOG_BOUNDS.maxReadBytes,
      timeoutMs: expect.any(Number),
    });
    if (metricsRes.status === "ok") {
      expect(metricsRes.parsed.points[0]!.metrics.loss).toBe(0.42);
      expect(metricsRes.parsed.terminalState.status).toBe("completed");
    }
    reg.close();
  });
});

describe("M4b HTTP routes, Snapshot/SSE exclusion, and FixtureStore parity", () => {
  it("serves all 5 HTTP routes cleanly and keeps raw log bodies completely out of Snapshot/SSE", async () => {
    const dir = makeTempDir();
    const runRoot = path.join(dir, "runs");
    fs.mkdirSync(runRoot, { recursive: true });
    const secretSentinel = "RAW_LOG_SENTINEL_MUST_NOT_APPEAR_IN_SNAPSHOT_OR_SSE";
    fs.writeFileSync(path.join(runRoot, "train.log"), `line1\n${secretSentinel}\n`);
    fs.writeFileSync(
      path.join(runRoot, "metrics.jsonl"),
      JSON.stringify({ runId: "r-http", attempt: 1, step: 10, timestamp: 1_500, metrics: { loss: 0.33 } }) + "\n",
    );

    const reg = new Registry(":memory:");
    const ws = reg.createWorkstream("HTTP WS", null, 1_000);
    const rootsConfig: ExperimentRootsConfig = {
      roots: [{ rootId: "runs", workstreamId: ws.id, hostId: "local", path: runRoot, label: "Local runs", enabled: true }],
    };
    const reader = new ExperimentLogReader({ getRootsConfig: () => rootsConfig });
    const srv = await startRouteServer({
      registry: reg,
      reader,
      getRootsConfig: () => rootsConfig,
      getRemoteHostsConfig: () => null,
      getActorsContext: () => ({
        agents: [],
        workstreams: [{ id: ws.id, name: ws.name, mainId: null, threadIds: [], orchestratorId: null }],
      }),
      sendJson,
      readJson,
    });

    try {
      // POST register text log
      const regText = await fetch(`${srv.baseUrl}/api/workstreams/${ws.id}/experiment-logs`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ hostId: "local", rootId: "runs", relPath: "train.log", kind: "text", label: "Train" }),
      });
      expect(regText.status).toBe(201);
      const { source: textSrc } = (await regText.json()) as { source: { sourceId: string } };

      // POST register metrics log
      const regMetrics = await fetch(`${srv.baseUrl}/api/workstreams/${ws.id}/experiment-logs`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          hostId: "local",
          rootId: "runs",
          relPath: "metrics.jsonl",
          kind: "metrics_jsonl",
          label: "Metrics",
        }),
      });
      expect(regMetrics.status).toBe(201);
      const { source: metricsSrc } = (await regMetrics.json()) as { source: { sourceId: string } };

      // GET list returns metadata only (zero raw log bodies)
      const listRes = await fetch(`${srv.baseUrl}/api/workstreams/${ws.id}/experiment-logs`);
      expect(listRes.status).toBe(200);
      const listText = await listRes.text();
      expect(listText).not.toContain(secretSentinel);
      const listJson = JSON.parse(listText) as WorkstreamExperimentLogsResponse;
      expect(listJson.remoteLogsEnabled).toBe(false);
      expect(listJson.roots).toHaveLength(1);
      expect(listJson.sources).toHaveLength(2);

      // GET tail returns bounded plain text
      const tailRes = await fetch(`${srv.baseUrl}/api/experiment-logs/${textSrc.sourceId}/tail?bytes=4096`);
      expect(tailRes.status).toBe(200);
      const tailJson = (await tailRes.json()) as ExperimentLogTailResponse;
      expect(tailJson.status).toBe("ok");
      if (tailJson.status === "ok") {
        expect(tailJson.contentType).toBe("text/plain");
        expect(tailJson.text).toContain(secretSentinel);
      }

      // GET metrics returns structured metrics & explicit terminal status
      const metricsRes = await fetch(`${srv.baseUrl}/api/experiment-logs/${metricsSrc.sourceId}/metrics?runId=r-http`);
      expect(metricsRes.status).toBe(200);
      const metricsJson = (await metricsRes.json()) as ExperimentLogMetricsResponse;
      expect(metricsJson.status).toBe("ok");
      if (metricsJson.status === "ok") {
        expect(metricsJson.parsed.points[0]!.metrics.loss).toBe(0.33);
        expect(metricsJson.parsed.terminalState.status).toBe("in_progress_or_unknown");
      }

      // Verify Snapshot/SSE payload built from registry contains ZERO raw log bodies
      const snapshotPayload: Snapshot = {
        generatedAt: Date.now(),
        agents: [],
        health: [{ source: "registry", ok: true, error: null, count: 0 }],
        workstreams: reg.listWorkstreams().map((w) => ({
          id: w.id,
          name: w.name,
          mainId: w.main_agent_id,
          threadIds: w.thread_ids,
          orchestratorId: w.orchestrator_id ?? null,
        })),
        ideas: [],
        ideaLinks: [],
        rootFindings: {},
        boards: [],
        boardSeats: [],
        boardTopics: [],
        todoCounts: reg.todos.workstreamSummaries(),
      };
      const sseFrame = `data: ${JSON.stringify(snapshotPayload)}\n\n`;
      expect(sseFrame).not.toContain(secretSentinel);
      expect(sseFrame).not.toContain("experiment_log_sources");

      // DELETE removes metadata only (does not delete file on disk!)
      const delRes = await fetch(`${srv.baseUrl}/api/experiment-logs/${textSrc.sourceId}`, { method: "DELETE" });
      expect(delRes.status).toBe(200);
      expect(fs.existsSync(path.join(runRoot, "train.log"))).toBe(true);
    } finally {
      await srv.close();
      reg.close();
    }
  });

  it("provides full FixtureStore parity for all 5 M4b routes without putting raw log bodies in Snapshot", async () => {
    const dataset = loadFixtureDataset("ordinary");
    expect(dataset).not.toBeNull();
    const store = new FixtureStore(dataset!);
    const snap = store.getSnapshot();
    const wsId = snap.workstreams![0]!.id;

    // Raw log bodies never appear in FixtureStore snapshot
    const serializedSnap = JSON.stringify(snap);
    expect(serializedSnap).not.toContain("init seed=42");
    expect(serializedSnap).not.toContain("exp-01/train.log");

    // GET list
    const initial = await store.request<WorkstreamExperimentLogsResponse>("GET", `/api/workstreams/${wsId}/experiment-logs`);
    expect(initial.remoteLogsEnabled).toBe(false);
    expect(initial.roots.length).toBeGreaterThanOrEqual(1);
    expect(initial.sources.length).toBeGreaterThanOrEqual(2);

    const textSrc = initial.sources.find((s) => s.kind === "text")!;
    const metricsSrc = initial.sources.find((s) => s.kind === "metrics_jsonl")!;

    // GET tail
    const tail = await store.request<ExperimentLogTailResponse>("GET", `/api/experiment-logs/${textSrc.sourceId}/tail?bytes=1024`);
    expect(tail.status).toBe("ok");
    if (tail.status === "ok") {
      expect(tail.contentType).toBe("text/plain");
      expect(tail.text).toContain("step=20");
    }

    // GET metrics
    const metrics = await store.request<ExperimentLogMetricsResponse>(
      "GET",
      `/api/experiment-logs/${metricsSrc.sourceId}/metrics?runId=exp-01`,
    );
    expect(metrics.status).toBe("ok");
    if (metrics.status === "ok") {
      expect(metrics.parsed.points).toHaveLength(2);
      expect(metrics.parsed.terminalState.status).toBe("in_progress_or_unknown");
      expect(metrics.parsed.terminalState.inferredFromEof).toBe(false);
    }

    // POST rejects traversal
    await expect(
      store.request("POST", `/api/workstreams/${wsId}/experiment-logs`, {
        hostId: "local",
        rootId: "local-runs",
        relPath: "../escape.log",
        kind: "text",
      }),
    ).rejects.toThrow();

    // POST registers new source, then DELETE removes it
    const created = await store.request<{ source: { sourceId: string; label: string } }>(
      "POST",
      `/api/workstreams/${wsId}/experiment-logs`,
      {
        hostId: "local",
        rootId: "local-runs",
        relPath: "exp-02/eval.log",
        kind: "text",
        label: "Eval log",
      },
    );
    expect(created.source.label).toBe("Eval log");

    const del = await store.request<{ sourceId: string; deleted: boolean }>(
      "DELETE",
      `/api/experiment-logs/${created.source.sourceId}`,
    );
    expect(del.deleted).toBe(true);
  });
});
