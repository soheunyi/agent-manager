import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import { Registry } from "../server/registry.ts";
import { inspectStoppedMode, reserveModeAwareService, reserveServiceProfile } from "../server/registryWriter.ts";
import { trialOperator } from "../server/trialOperator.ts";
import { workersOn } from "../server/workersOn.ts";
import { view } from "./helpers.ts";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const TOOLS_DIR = join(REPO_ROOT, "plugin", "skills", "agent-manager");

// Protected server/mergeApproval.ts stays untouched in GATE_PATHS (zero PR-only imports)
// for watchMain and isAnswerLine. None of these PR runtime modules may load in any server run.
const RETIRED_PR_MODULES = [
  "server/prReviewRuntime.ts",
  "server/localTrial.ts",
  "server/localReviewService.ts",
  "server/serverReviewHost.ts",
  "server/reviewRuntime.ts",
  "server/localReviewDelivery.ts",
  "server/mergeQueue.ts",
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

function seedCodexThreads(home: string, ids: readonly string[]): void {
  mkdirSync(join(home, ".codex/sessions"), { recursive: true });
  const codexDb = new DatabaseSync(join(home, ".codex/state_5.sqlite"));
  codexDb.exec(
    "CREATE TABLE threads(id TEXT, cwd TEXT, title TEXT, name TEXT, model TEXT, updated_at_ms INTEGER, updated_at INTEGER, agent_nickname TEXT, source TEXT, originator TEXT, archived INTEGER, thread_source TEXT, rollout_path TEXT);" +
    "CREATE TABLE thread_spawn_edges(parent_thread_id TEXT, child_thread_id TEXT, status TEXT);",
  );
  const nowMs = Date.now();
  for (const id of ids) {
    const rollout = join(home, ".codex/sessions", `rollout-${id}.jsonl`);
    writeFileSync(rollout, "\n");
    codexDb.prepare("INSERT INTO threads VALUES(?,?,?,?,?,?,?,?,?,'Codex Desktop',0,'user',?)")
      .run(id, home, id, id, "gpt-5", nowMs, Math.floor(nowMs / 1000), null, null, rollout);
  }
  codexDb.close();
}

async function createFakeCodexProxy(home: string, activeIds: readonly string[], binDir: string): Promise<void> {
  const proxy = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(proxy, "listening");
  cleanups.push(() => new Promise<void>(resolve => {
    for (const c of proxy.clients) c.terminate();
    proxy.close(() => resolve());
  }));
  const addr = proxy.address();
  if (typeof addr !== "object" || !addr) throw new Error("missing proxy address");
  const activeSet = new Set(activeIds);
  proxy.on("connection", wsConn => wsConn.on("message", data => {
    const { id, method, params } = JSON.parse(data.toString());
    if (!id) return;
    let result: unknown = {};
    if (method === "thread/read") {
      const tid = String(params?.threadId ?? "");
      result = { thread: { id: tid, status: { type: activeSet.has(tid) ? "active" : "notLoaded" } } };
    }
    if (method === "thread/turns/list") result = { data: [{ id: "turn1", status: "inProgress", items: [] }] };
    wsConn.send(JSON.stringify({ id, result }));
  }));
  mkdirSync(binDir, { recursive: true });
  writeFileSync(
    join(binDir, "codex"),
    `#!${process.execPath}\nconst net=require('node:net');const s=net.connect(${addr.port},'127.0.0.1');process.stdin.pipe(s).pipe(process.stdout);\n`,
    { mode: 0o700 },
  );
  // Keep home referenced so callers share the fixture lifetime.
  expect(existsSync(home)).toBe(true);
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

describe("Phase 3 Auto PR server sunset", () => {
  it("never starts or resumes Auto PR on an existing Project Atlas + Transport install with historical pr-review.db and main_bindings", async () => {
    const home = makeHome("p3s-dev-");
    mkdirSync(join(home, ".config"), { recursive: true, mode: 0o700 });
    mkdirSync(join(home, ".config", "agent-manager"), { recursive: true, mode: 0o700 });

    // Seed a real historical pr-review.db (including an active server review_writer row)
    // as an existing development laptop has.
    const ledgerPath = join(home, ".config", "agent-manager", "reviews", "pr-review.db");
    execFileSync("python3", [
      "-I",
      "-B",
      "-c",
      `import sys; sys.path.insert(0, ${JSON.stringify(TOOLS_DIR)}); import pr_review as r\nwith r.ledger() as db:\n  db.execute("CREATE TABLE IF NOT EXISTS review_writer(repo TEXT PRIMARY KEY, mode TEXT NOT NULL, instance TEXT NOT NULL, workstream TEXT NOT NULL, generation INTEGER NOT NULL)")\n  db.execute("INSERT OR REPLACE INTO review_writer VALUES(?,?,?,?,?)", (r.REPO, 'server', 'hist-instance', 'hist-ws', 1))\n  db.execute("INSERT INTO heads(pr,sha,base,author,state) VALUES(382,?,?,'human','pending')",('a'*40,'b'*40))\n  db.execute("INSERT INTO reviews(pr,sha,url,report,result,routed) VALUES(382,?,'https://example.invalid/382','No findings','clean',1)",('a'*40,))`,
    ], { env: { HOME: home, PATH: process.env.PATH } });
    const ledgerBefore = new DatabaseSync(ledgerPath, { readOnly: true });
    const snapshotLedger = (db: DatabaseSync) => JSON.stringify([
      db.prepare("SELECT * FROM review_writer").all(),
      db.prepare("SELECT pr,sha,state FROM heads ORDER BY pr").all(),
      db.prepare("SELECT pr,sha,result FROM reviews ORDER BY pr").all(),
    ]);
    const initialLedgerState = snapshotLedger(ledgerBefore);
    ledgerBefore.close();

    seedCodexThreads(home, ["main1", "idea1", "main2", "idea2"]);
    reserveServiceProfile().close();
    const regPath = join(home, ".config/agent-manager/registry.db");
    const reg = new Registry(regPath);
    const ids = reg.reconcile(
      ["main1", "idea1", "main2", "idea2"].map(id => view({ key: `codex-app:${id}`, source: "codex-app", kind: "codex" })),
      1,
      true,
    );
    const agent = (id: string) => ids.get(`codex-app:${id}`)!.id;
    const atlas = reg.createWorkstream("Project Atlas", agent("main1"));
    reg.addThread(atlas.id, agent("idea1"), 2);
    const atlasIdea = reg.addIdea(atlas.id, "Architecture Audit", "", "user", false);
    reg.setAgentIdea(agent("idea1"), atlasIdea.id, "user");

    const transport = reg.createWorkstream("Transport", agent("main2"));
    reg.addThread(transport.id, agent("idea2"), 2);
    const transportIdea = reg.addIdea(transport.id, "Routing", "", "user", false);
    reg.setAgentIdea(agent("idea2"), transportIdea.id, "user");

    // Pre-populate historical main_bindings table as an existing laptop has.
    reg.getDatabase().exec("CREATE TABLE main_bindings(workstream TEXT PRIMARY KEY, id TEXT NOT NULL) STRICT");
    reg.getDatabase().prepare("INSERT INTO main_bindings VALUES(?,?)").run(atlas.id, "historical-binding-id");
    reg.close();

    const op = trialOperator(() => true);
    const activeMode = op.activate(op.stage({ workstream: atlas.id }, 0), [
      { workstream: atlas.id, agent: agent("idea1"), idea: atlasIdea.id, threadId: "idea1" },
    ]);
    op.extend(activeMode, { workstream: transport.id, project: "Transport" }, [
      { workstream: transport.id, agent: agent("idea2"), idea: transportIdea.id, threadId: "idea2" },
    ]);

    // Place tripwire gh and python3 executables on PATH: neither may ever be spawned by the server.
    const binDir = join(home, "tripwire-bin");
    const tripwireLog = join(home, "tripwire.log");
    await createFakeCodexProxy(home, ["idea1", "idea2"], binDir);
    for (const tool of ["gh", "python3"]) {
      writeFileSync(
        join(binDir, tool),
        `#!/bin/sh\necho "${tool} $@" >> ${JSON.stringify(tripwireLog)}\nexit 99\n`,
        { mode: 0o700 },
      );
    }

    // Boot 1 and Boot 2 (restart): verify zero Auto PR startup/resumption and full preservation of core features.
    for (const boot of ["boot1", "boot2"] as const) {
      const trace = writeModuleTracePreload(home, boot);
      const srv = await startServer(home, { pathEnv: binDir, tracePreload: trace.preload });
      try {
        const headers = { Authorization: `Bearer ${srv.token}`, "content-type": "application/json" };
        const snap = await (await fetch(`${srv.url}/api/snapshot`, { headers })).json() as {
          workstreams: Array<{ id: string; name: string; workerRouting?: { state: string } }>;
        };
        expect(snap.workstreams.map(w => [w.name, w.workerRouting?.state]).sort()).toEqual([
          [boot === "boot1" ? "Project Atlas" : "Agent Manager", "active"],
          ["Transport", "active"],
        ]);

        // Messaging and whoami stay intact.
        const whoRes = await fetch(`${srv.url}/api/act/whoami?agent=${encodeURIComponent("codex-app:idea1")}`, { headers });
        expect(whoRes.status).toBe(200);
        const sendRes = await fetch(`${srv.url}/api/act/send`, {
          method: "POST",
          headers,
          body: JSON.stringify({ from: agent("idea1"), to: agent("main1"), text: `Hello from ${boot}` }),
        });
        expect(sendRes.status).toBe(202);
        const inbox = await (await fetch(`${srv.url}/api/act/inbox?agent=${encodeURIComponent("codex-app:main1")}`, { headers })).json() as {
          text: string;
        };
        expect(inbox.text).toContain(`Hello from ${boot}`);

        // All PR commands fail immediately (403) before proof challenge.
        for (const cmd of [
          { op: "review-plan", key: `rp-${boot}`, pr: 382, head: "a".repeat(40), depth: "light", tier: "light" },
          { op: "dispute", key: `dp-${boot}`, pr: 382, head: "a".repeat(40) },
          { op: "merge-request", key: `mr-${boot}`, pr: 382, head: "a".repeat(40) },
          { op: "deployment-request", key: `dr-${boot}`, pr: 382, head: "a".repeat(40) },
        ]) {
          const res = await fetch(`${srv.url}/api/act/idea-worker`, {
            method: "POST",
            headers,
            body: JSON.stringify({ thread: "idea1", raw: JSON.stringify(cmd) }),
          });
          expect(res.status, cmd.op).toBe(403);
        }

        // Ordinary worker delegation accepts proof challenge (202).
        const dispatchRes = await fetch(`${srv.url}/api/act/idea-worker`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            thread: "idea1",
            raw: JSON.stringify({ op: "dispatch", key: `job-${boot}`, label: "audit", brief: "Check module graph", kind: "claude" }),
          }),
        });
        expect(dispatchRes.status).toBe(202);
        expect(await dispatchRes.json()).toMatchObject({ marker: expect.any(String) });

        // Active rename between Project Atlas and Agent Manager keeps working without migrating stored data.
        if (boot === "boot1") {
          const renamed = await fetch(`${srv.url}/api/workstreams/${atlas.id}`, {
            method: "PATCH",
            headers,
            body: JSON.stringify({ name: "Agent Manager" }),
          });
          expect(renamed.status).toBe(200);
        }
      } finally {
        await srv.stop();
      }

      const loaded = readFileSync(trace.traceLog, "utf8");
      for (const mod of RETIRED_PR_MODULES) {
        expect(loaded, `${boot} must not load ${mod}`).not.toContain(mod);
      }
    }

    // Neither gh nor python3 was ever invoked, and historical DB records were left completely untouched.
    expect(existsSync(tripwireLog)).toBe(false);
    const ledgerAfter = new DatabaseSync(ledgerPath, { readOnly: true });
    try {
      expect(snapshotLedger(ledgerAfter)).toBe(initialLedgerState);
    } finally {
      ledgerAfter.close();
    }
    const regAfter = new DatabaseSync(regPath, { readOnly: true });
    try {
      expect(regAfter.prepare("SELECT id FROM main_bindings WHERE workstream=?").get(atlas.id)?.id).toBe("historical-binding-id");
    } finally {
      regAfter.close();
    }

    // Stopped-profile drain + rollback preserves a backup containing the historical pr-review.db.
    const stoppedMode = inspectStoppedMode().mode!;
    const rollbackOp = trialOperator(() => true);
    expect(rollbackOp.rollback(rollbackOp.drain(stoppedMode))).toBeNull();
    const backupDirs = readdirSync(join(home, ".config/agent-manager/writer/backups")).filter(d => d.includes("-rollback-"));
    expect(backupDirs.length).toBeGreaterThanOrEqual(1);
    expect(existsSync(join(home, ".config/agent-manager/writer/backups", backupDirs[0]!, "pr-review.db"))).toBe(true);
  }, 30_000);

  it("enables workersOn and recovery for both Project Atlas and research projects without pr-review.db, main_bindings, gh, or python3", async () => {
    const home = makeHome("p3s-fresh-");
    seedCodexThreads(home, ["main1", "idea1", "main2", "idea2"]);
    reserveServiceProfile().close();
    const regPath = join(home, ".config/agent-manager/registry.db");
    const reg = new Registry(regPath);
    const ids = reg.reconcile(
      ["main1", "idea1", "main2", "idea2"].map(id => view({ key: `codex-app:${id}`, source: "codex-app", kind: "codex" })),
      1,
      true,
    );
    const atlas = reg.createWorkstream("Project Atlas", ids.get("codex-app:main1")!.id);
    reg.addThread(atlas.id, ids.get("codex-app:idea1")!.id, 2);
    const idea = reg.addIdea(atlas.id, "Core", "", "user", false);
    reg.setAgentIdea(ids.get("codex-app:idea1")!.id, idea.id, "user");
    const bio = reg.createWorkstream("Biology", ids.get("codex-app:main2")!.id);
    reg.addThread(bio.id, ids.get("codex-app:idea2")!.id, 2);
    const bioIdea = reg.addIdea(bio.id, "Assay", "", "user", false);
    reg.setAgentIdea(ids.get("codex-app:idea2")!.id, bioIdea.id, "user");
    reg.close();

    // workersOn works uniformly for Project Atlas and ordinary research workstreams with no pr-review.db.
    expect(workersOn("Project Atlas")).toEqual({ workstream: "Project Atlas", changed: true });
    expect(workersOn("Biology")).toEqual({ workstream: "Biology", changed: true });
    expect(existsSync(join(home, ".config/agent-manager/reviews/pr-review.db"))).toBe(false);

    const freshBin = join(home, "fresh-bin");
    await createFakeCodexProxy(home, ["idea1", "idea2"], freshBin);
    const trace = writeModuleTracePreload(home, "fresh-atlas");
    const srv = await startServer(home, { pathEnv: freshBin, tracePreload: trace.preload });
    try {
      const headers = { Authorization: `Bearer ${srv.token}`, "content-type": "application/json" };
      const snap = await (await fetch(`${srv.url}/api/snapshot`, { headers })).json() as {
        workstreams: Array<{ name: string; workerRouting?: { state: string } }>;
      };
      expect(snap.workstreams.map(w => [w.name, w.workerRouting?.state]).sort()).toEqual([
        ["Biology", "active"],
        ["Project Atlas", "active"],
      ]);

      const dispatchRes = await fetch(`${srv.url}/api/act/idea-worker`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          thread: "idea1",
          raw: JSON.stringify({ op: "dispatch", key: "fresh-1", label: "core", brief: "Inspect", kind: "claude" }),
        }),
      });
      expect(dispatchRes.status).toBe(202);
    } finally {
      await srv.stop();
    }

    const loaded = readFileSync(trace.traceLog, "utf8");
    for (const mod of RETIRED_PR_MODULES) {
      expect(loaded, `fresh Project Atlas must not load ${mod}`).not.toContain(mod);
    }
    expect(existsSync(join(home, ".config/agent-manager/reviews/pr-review.db"))).toBe(false);

    const regCheck = new DatabaseSync(regPath, { readOnly: true });
    try {
      expect(regCheck.prepare("SELECT 1 FROM sqlite_master WHERE name='main_bindings'").get()).toBeUndefined();
      expect(regCheck.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name LIKE 'main_binding_%'").get()).toBeUndefined();
    } finally {
      regCheck.close();
    }

    // Stopped-profile drain + rollback succeeds cleanly with no pr-review.db.
    const mode = inspectStoppedMode().mode!;
    const op = trialOperator(() => true);
    expect(op.rollback(op.drain(mode))).toBeNull();
    const res = reserveModeAwareService();
    try {
      expect(res.mode).toBeNull();
    } finally {
      res.db.close();
    }
  }, 25_000);

  it("removes unused server/prReviewRuntime.ts and all active production imports of retired PR runtime modules", () => {
    expect(existsSync(join(REPO_ROOT, "server/prReviewRuntime.ts"))).toBe(false);
    const activeFiles = [
      "server/main.ts",
      "server/localTrialCore.ts",
      "server/localTrial.ts",
      "server/trialOperator.ts",
      "server/trialBackup.ts",
      "server/workersOn.ts",
    ];
    const forbidden = [
      "prReviewRuntime",
      "localReviewService",
      "serverReviewHost",
      "reviewRuntime",
      "localReviewDelivery",
      "mergeQueue",
      "mainBinding",
      "trialReview",
    ];
    for (const rel of activeFiles) {
      const content = readFileSync(join(REPO_ROOT, rel), "utf8");
      for (const mod of forbidden) {
        expect(content, `${rel} must not reference ${mod}`).not.toContain(mod);
      }
    }
  });
});
