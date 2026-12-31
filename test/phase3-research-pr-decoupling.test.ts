import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import { isMergeAnswerLine } from "../server/approvalLineGuard.ts";
import { isAnswerLine } from "../server/mergeApproval.ts";
import { Registry } from "../server/registry.ts";
import { reserveModeAwareService, reserveServiceProfile } from "../server/registryWriter.ts";
import { trialOperator } from "../server/trialOperator.ts";
import { workersOn } from "../server/workersOn.ts";
import { view } from "./helpers.ts";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const TOOLS_DIR = join(REPO_ROOT, "plugin", "skills", "agent-manager");

const PR_ONLY_MODULES = [
  "server/prReviewRuntime.ts",
  "server/localTrial.ts",
  "server/localReviewService.ts",
  "server/serverReviewHost.ts",
  "server/reviewRuntime.ts",
  "server/localReviewDelivery.ts",
  "server/mergeQueue.ts",
  "server/mergeApproval.ts",
  "server/mainBinding.ts",
  "server/trialReview.ts",
] as const;

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
  vi.unstubAllEnvs();
});

function makeHome(prefix: string): string {
  const home = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  cleanups.push(() => rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  vi.stubEnv("HOME", home);
  for (const key of ["CODEX_HOME", "AM_REGISTRY", "AM_HUB_MODE", "AM_HUB_WORKSTREAMS_SHA256", "AM_CODEX_SECOND_WORKERS"]) {
    vi.stubEnv(key, undefined);
  }
  return home;
}

function writeModuleTracePreload(home: string, tag: string): { preload: string; traceLog: string } {
  const traceLog = join(home, `loaded-${tag}.log`);
  const preload = join(home, `trace-${tag}.mjs`);
  writeFileSync(
    preload,
    [
      'import { appendFileSync } from "node:fs";',
      'import { registerHooks } from "node:module";',
      `const logFile = ${JSON.stringify(traceLog)};`,
      "registerHooks({",
      "  load(url, context, nextLoad) {",
      '    if (url.startsWith("file://")) appendFileSync(logFile, url + "\\n");',
      "    return nextLoad(url, context);",
      "  },",
      "});",
      "",
    ].join("\n"),
  );
  return { preload, traceLog };
}

let sockSeq = 0;
async function startServer(
  home: string,
  options: { pathEnv: string; tracePreload: string },
): Promise<{ url: string; token: string; stop: () => Promise<void> }> {
  const socket = join(home, `h${++sockSeq}.sock`);
  const herdr = createServer(conn => {
    conn.on("error", () => {});
    let buf = "";
    conn.on("data", chunk => {
      buf += chunk.toString("utf8");
      while (buf.includes("\n")) {
        const line = buf.slice(0, buf.indexOf("\n"));
        buf = buf.slice(line.length + 1);
        const { id, method } = JSON.parse(line);
        let result: unknown = {};
        if (method === "agent.list") result = { agents: [] };
        if (method === "tab.list") result = { tabs: [] };
        if (method === "workspace.list") result = { workspaces: [] };
        conn.write(JSON.stringify({ id, result }) + "\n");
      }
    });
  });
  cleanups.push(() => new Promise<void>(resolve => herdr.close(() => resolve())));
  herdr.listen(socket);
  await once(herdr, "listening");

  const configDir = join(home, ".config", "agent-manager");
  mkdirSync(join(home, ".config"), { recursive: true, mode: 0o700 });
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const token = "fixture".repeat(6);
  writeFileSync(join(configDir, "token"), token, { mode: 0o600 });

  const child = spawn(process.execPath, ["--import", options.tracePreload, join(REPO_ROOT, "server/main.ts")], {
    cwd: REPO_ROOT,
    env: {
      HOME: home,
      PATH: options.pathEnv,
      AM_PORT: "0",
      AM_HERDR_SOCKET: socket,
      AM_TOKEN_USAGE: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exit = once(child, "exit");
  let out = "";
  child.stdout.on("data", d => { out += d; });
  child.stderr.on("data", d => { out += d; });
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      await exit;
    }
  };
  cleanups.push(stop);
  await vi.waitFor(() => {
    if (child.exitCode !== null) throw new Error(`server exited early (${child.exitCode}): ${out}`);
    expect(out).toContain("agent-manager on ");
  }, { timeout: 10_000 });
  const url = /agent-manager on (http:\/\/127\.0\.0\.1:\d+)/.exec(out)![1]!;
  return { url, token, stop };
}

describe("Phase 3 research runtime PR decoupling", () => {
  it("runs research startup, messaging, and ordinary worker delegation with no gh, no pr-review.db, no main_bindings, and zero PR-only modules loaded", async () => {
    const home = makeHome("p3d-res-");
    const emptyBin = join(home, "empty-bin");
    mkdirSync(emptyBin);

    // 1. Fresh default startup (no active local dispatch mode): zero PR-only modules loaded.
    const freshTrace = writeModuleTracePreload(home, "fresh");
    const freshSrv = await startServer(home, { pathEnv: emptyBin, tracePreload: freshTrace.preload });
    try {
      const snapRes = await fetch(`${freshSrv.url}/api/snapshot`, {
        headers: { Authorization: `Bearer ${freshSrv.token}` },
      });
      expect(snapRes.status).toBe(200);
    } finally {
      await freshSrv.stop();
    }
    const freshLoaded = readFileSync(freshTrace.traceLog, "utf8");
    for (const mod of PR_ONLY_MODULES) {
      expect(freshLoaded, `unexpected PR-only module on fresh research startup: ${mod}`).not.toContain(mod);
    }
    expect(existsSync(join(home, ".config/agent-manager/reviews/pr-review.db"))).toBe(false);

    // 2. Active ordinary research project ("Biology") with Main + enrolled Idea chat (no gh, no python3).
    mkdirSync(join(home, ".codex/sessions"), { recursive: true });
    const codexDb = new DatabaseSync(join(home, ".codex/state_5.sqlite"));
    codexDb.exec(
      "CREATE TABLE threads(id TEXT, cwd TEXT, title TEXT, name TEXT, model TEXT, updated_at_ms INTEGER, updated_at INTEGER, agent_nickname TEXT, source TEXT, originator TEXT, archived INTEGER, thread_source TEXT, rollout_path TEXT);" +
      "CREATE TABLE thread_spawn_edges(parent_thread_id TEXT, child_thread_id TEXT, status TEXT);",
    );
    const nowMs = Date.now();
    for (const id of ["main1", "idea1"]) {
      const rollout = join(home, ".codex/sessions", `rollout-${id}.jsonl`);
      writeFileSync(rollout, "\n");
      codexDb.prepare("INSERT INTO threads VALUES(?,?,?,?,?,?,?,?,?,'Codex Desktop',0,'user',?)")
        .run(id, home, id, id, "gpt-5", nowMs, Math.floor(nowMs / 1000), null, null, rollout);
    }
    codexDb.close();

    const regPath = join(home, ".config/agent-manager/registry.db");
    const reg = new Registry(regPath);
    const ids = reg.reconcile(
      [
        view({ key: "codex-app:main1", source: "codex-app", kind: "codex" }),
        view({ key: "codex-app:idea1", source: "codex-app", kind: "codex" }),
      ],
      1,
      true,
    );
    const mainId = ids.get("codex-app:main1")!.id;
    const ideaAgentId = ids.get("codex-app:idea1")!.id;
    const ws = reg.createWorkstream("Biology", mainId);
    reg.addThread(ws.id, ideaAgentId, 2);
    const idea = reg.addIdea(ws.id, "Cell assay", "", "user", false);
    reg.setAgentIdea(ideaAgentId, idea.id, "user");
    reg.close();

    expect(workersOn("Biology")).toEqual({ workstream: "Biology", changed: true });

    // Provide a fake `codex` proxy binary in a bin dir that still has NO `gh` and NO `python3`.
    const proxy = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await once(proxy, "listening");
    cleanups.push(() => new Promise<void>(resolve => {
      for (const c of proxy.clients) c.terminate();
      proxy.close(() => resolve());
    }));
    const addr = proxy.address();
    if (typeof addr !== "object" || !addr) throw new Error("missing proxy address");
    proxy.on("connection", wsConn => wsConn.on("message", data => {
      const { id, method, params } = JSON.parse(data.toString());
      if (!id) return;
      let result: unknown = {};
      if (method === "thread/read") {
        const tid = String(params?.threadId ?? "");
        result = { thread: { id: tid, status: { type: tid === "idea1" ? "active" : "notLoaded" } } };
      }
      if (method === "thread/turns/list") result = { data: [{ id: "turn1", status: "inProgress", items: [] }] };
      wsConn.send(JSON.stringify({ id, result }));
    }));
    const researchBin = join(home, "research-bin");
    mkdirSync(researchBin);
    writeFileSync(
      join(researchBin, "codex"),
      `#!${process.execPath}\nconst net=require('node:net');const s=net.connect(${addr.port},'127.0.0.1');process.stdin.pipe(s).pipe(process.stdout);\n`,
      { mode: 0o700 },
    );

    const activeTrace = writeModuleTracePreload(home, "active");
    const srv = await startServer(home, { pathEnv: researchBin, tracePreload: activeTrace.preload });
    try {
      const headers = { Authorization: `Bearer ${srv.token}`, "content-type": "application/json" };
      // Snapshot shows Biology active with enrolled Idea.
      const snap = await (await fetch(`${srv.url}/api/snapshot`, { headers })).json() as {
        workstreams: Array<{ id: string; name: string; workerRouting?: { state: string } }>;
      };
      expect(snap.workstreams).toEqual([
        expect.objectContaining({ id: ws.id, name: "Biology", workerRouting: expect.objectContaining({ state: "active" }) }),
      ]);

      // Messaging works without PR infrastructure.
      const sendRes = await fetch(`${srv.url}/api/act/send`, {
        method: "POST",
        headers,
        body: JSON.stringify({ from: ideaAgentId, to: mainId, text: "Check control sample." }),
      });
      expect(sendRes.status).toBe(202);
      const inbox = await (await fetch(`${srv.url}/api/act/inbox?agent=${encodeURIComponent("codex-app:main1")}`, { headers })).json() as {
        text: string;
      };
      expect(inbox.text).toContain("Check control sample.");

      // PR review commands fail immediately (403), while ordinary worker delegation accepts proof challenge (202).
      const reviewRes = await fetch(`${srv.url}/api/act/idea-worker`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          thread: "idea1",
          raw: JSON.stringify({ op: "review-plan", key: "r1", pr: 1, head: "a".repeat(40), depth: "light", tier: "light" }),
        }),
      });
      expect(reviewRes.status).toBe(403);

      const dispatchRes = await fetch(`${srv.url}/api/act/idea-worker`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          thread: "idea1",
          raw: JSON.stringify({ op: "dispatch", key: "bio-1", label: "assay", brief: "Summarize plate 1", kind: "claude" }),
        }),
      });
      expect(dispatchRes.status).toBe(202);
      expect(await dispatchRes.json()).toMatchObject({ marker: expect.any(String) });
    } finally {
      await srv.stop();
    }

    const activeLoaded = readFileSync(activeTrace.traceLog, "utf8");
    for (const mod of PR_ONLY_MODULES) {
      expect(activeLoaded, `unexpected PR-only module in active research mode: ${mod}`).not.toContain(mod);
    }
    expect(existsSync(join(home, ".config/agent-manager/reviews/pr-review.db"))).toBe(false);
    const regCheck = new DatabaseSync(regPath, { readOnly: true });
    try {
      expect(regCheck.prepare("SELECT 1 FROM sqlite_master WHERE name='main_bindings'").get()).toBeUndefined();
      expect(regCheck.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name LIKE 'main_bindings_%'").get()).toBeUndefined();
    } finally {
      regCheck.close();
    }
  }, 25_000);

  it("preserves the existing Project Atlas development review runtime and main_bindings path", async () => {
    const home = makeHome("p3d-dev-");
    mkdirSync(join(home, ".config"), { recursive: true, mode: 0o700 });
    mkdirSync(join(home, ".config", "agent-manager"), { recursive: true, mode: 0o700 });
    execFileSync("python3", [
      "-I",
      "-B",
      "-c",
      `import sys; sys.path.insert(0, ${JSON.stringify(TOOLS_DIR)}); import pr_review as r\nwith r.ledger(): pass`,
    ], { env: { HOME: home, PATH: process.env.PATH } });

    reserveServiceProfile().close();
    const regPath = join(home, ".config/agent-manager/registry.db");
    const reg = new Registry(regPath);
    const atlas = reg.createWorkstream("Project Atlas", null);
    const transport = reg.createWorkstream("Transport", null);
    reg.close();

    const op = trialOperator(() => true);
    const mode = op.activate(op.stage({ workstream: atlas.id }, 0), []);
    op.extend(mode, { workstream: transport.id, project: "Transport" }, []);

    const devBin = join(home, "dev-bin");
    mkdirSync(devBin);
    const pyExe = execFileSync("python3", ["-c", "import sys; print(sys.executable)"], { encoding: "utf8" }).trim();
    symlinkSync(pyExe, join(devBin, "python3"));
    writeFileSync(join(devBin, "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });

    const devTrace = writeModuleTracePreload(home, "dev");
    const srv = await startServer(home, { pathEnv: devBin, tracePreload: devTrace.preload });
    try {
      const snap = await (await fetch(`${srv.url}/api/snapshot`, {
        headers: { Authorization: `Bearer ${srv.token}` },
      })).json() as { workstreams: Array<{ name: string }> };
      expect(snap.workstreams.map(w => w.name).sort()).toEqual(["Project Atlas", "Transport"]);
    } finally {
      await srv.stop();
    }

    const devLoaded = readFileSync(devTrace.traceLog, "utf8");
    expect(devLoaded).toContain("server/prReviewRuntime.ts");
    expect(devLoaded).toContain("server/mainBinding.ts");
    expect(devLoaded).toContain("server/mergeQueue.ts");
    expect(devLoaded).toContain("server/localReviewService.ts");

    const regCheck = new DatabaseSync(regPath, { readOnly: true });
    try {
      expect(regCheck.prepare("SELECT 1 FROM sqlite_master WHERE name='main_bindings'").get()).toBeDefined();
    } finally {
      regCheck.close();
    }
    const activeRes = reserveModeAwareService();
    try {
      expect(activeRes.mode?.project).toBe("Project Atlas");
    } finally {
      activeRes.db.close();
    }
  }, 20_000);

  it("keeps isMergeAnswerLine identical to mergeApproval.isAnswerLine", () => {
    const samples = [
      "approve #17 ab1234567890abcd",
      "decline #17 ab1234567890abcd",
      "승인 #17 ab1234567890abcd",
      "거절 #17 ab1234567890abcd",
      "  approve #1 0123456789abcdef  ",
      "APPROVE #17 ab1234567890abcd",
      "approve #17 ab1234567890abc",
      "approve #17 ab1234567890abcde",
      "approve #17 AB1234567890ABCD",
      "please approve #17 ab1234567890abcd",
      "approve #17 ab1234567890abcd extra",
      "ok #17 ab1234567890abcd",
      "",
    ];
    for (const text of samples) {
      expect(isMergeAnswerLine(text), text).toBe(isAnswerLine(text));
    }
  });
});
