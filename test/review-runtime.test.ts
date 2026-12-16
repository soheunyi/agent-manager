import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ReviewRuntime } from "../server/reviewRuntime.ts";

const dir = resolve("plugin/skills/agent-manager");
const binding = { instance: "test", workstream: "ws", generation: 1 };
const ws = { id: "ws", name: "Agent Manager" };
const sha = "a".repeat(40);
const pull = { number: 1, user: { login: "soheunyi" }, state: "open", draft: false,
  base: { sha: "b".repeat(40) }, head: { sha } };
let home: string;

function python(source: string) {
  return execFileSync("python3", ["-I", "-B", "-c", [
    "import sys, pathlib", "sys.path.insert(0, sys.argv[1])", "import pr_review as r",
    "assert r.ROOT == pathlib.Path(sys.argv[2]) / '.config/agent-manager'", source,
  ].join("\n"), dir, home], { encoding: "utf8" }).trim();
}
function pulls(items: object[]) {
  writeFileSync(join(home, "pulls"), JSON.stringify(items));
}
function calls() {
  return readFileSync(join(home, "calls"), "utf8").trim().split("\n");
}
function fixture() {
  const host = {
    current: vi.fn(() => true),
    health: vi.fn(async () => ({ workstream: ws, workers: [], prReviewWake: true })),
    list: vi.fn(async () => ({ workstream: ws, agents: [
      { idea: "source", id: "owner", place: "idea", reach: { via: "codex" } },
      { idea: "source", id: "worker", place: "worker", reach: { via: "herdr" } },
    ] })),
    dispatch: vi.fn(async (_f: Record<string, unknown>): Promise<object> => ({ decision: "new-slot", agent: "reviewer" })),
    deliver: vi.fn(async (_f: Record<string, unknown>) => ({ status: "delivered" })),
  };
  return { host, runtime: new ReviewRuntime(binding, host) };
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "review-pass-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("PATH", home + ":" + process.env.PATH);
  writeFileSync(join(home, "calls"), "");
  pulls([pull]);
  writeFileSync(join(home, "gh"), `#!/usr/bin/env python3
import sys, json
from pathlib import Path
home = Path.home()
args = sys.argv[1:]
with (home/"calls").open("a") as f:
    print(" ".join(args), file=f)
if args[-1]=="user":
    result={"login":"soheunyi"}
elif "/pulls?" in args[-1]:
    result=[json.loads((home/"pulls").read_text())]
elif args[-1].endswith("/pulls/1"):
    result=next(p for p in json.loads((home/"pulls").read_text()) if p["number"]==1)
elif "/comments?" in args[-1]:
    result=[[]]
elif "--method" in args and "POST" in args:
    result=dict(user={"login":"soheunyi"},html_url="fixture",**json.load(sys.stdin))
elif any("/compare/" in a for a in args):
    result=[]
else:
    raise ValueError(args)
print(json.dumps(result))
`, { mode: 0o700 });
  python("with r.ledger() as db: r.record(db,1,'codex','source','worker')\nr._transfer_review_writer('test','ws',0,'server')");
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

it("runs one paginated inventory read per pass and dispatches each eligible revision once", async () => {
  const { host, runtime } = fixture();
  const first = runtime.reconcile();
  expect(runtime.reconcile()).toBe(first);
  const initial = await first;
  expect(initial).toMatchObject({ baseline: true, open: 1 });
  expect(await runtime.reconcile()).toMatchObject({ baseline: false, counts: {}, fingerprint: initial.fingerprint });
  expect(host.dispatch).toHaveBeenCalledOnce();
  expect(host.deliver).not.toHaveBeenCalled();
  const next = "c".repeat(40);
  pulls([{ ...pull, head: { sha: next } }]);
  expect(await runtime.reconcile()).toMatchObject({ counts: { "head-changed": 1 } });
  expect(host.dispatch).toHaveBeenCalledTimes(2);
  expect(host.dispatch.mock.calls[1]![0].brief).toContain(next);
  expect(calls().filter(s => s.includes("/pulls?"))).toHaveLength(3);
});

it("never replaces good inventory with partial responses or invents closures", async () => {
  const { host, runtime } = fixture();
  await runtime.reconcile();
  for (const bad of [[pull, pull], [{ ...pull, user: null }], [{ ...pull, base: {} }], [{}]]) {
    pulls(bad);
    await expect(runtime.reconcile()).rejects.toThrow("incomplete");
  }
  pulls([{ ...pull, draft: true }]);
  expect(await runtime.reconcile()).toMatchObject({ counts: { "ready-to-draft": 1 } });
  expect(host.dispatch).toHaveBeenCalledOnce();
});

it("processes a saved verdict even if the head stays unchanged", async () => {
  const { host, runtime } = fixture();
  await runtime.reconcile();
  python("with r.ledger() as db: db.execute(\"update heads set state='ready',body=?\",('Actionable findings\\n[P2] worker evidence',))");
  await runtime.reconcile("worker");
  await runtime.reconcile();
  expect(host.deliver).toHaveBeenCalledTimes(2);
  expect(host.deliver.mock.calls[1]![0]).toMatchObject({ agent: "worker", reviewKey: "fix-pr-1-" + sha,
    reviewReport: "Actionable findings\n[P2] worker evidence" });
  expect(calls().filter(s => s.includes("POST"))).toHaveLength(1);
});

it("coalesces completions received during a poll into one trailing pass", async () => {
  const { host, runtime } = fixture();
  host.health.mockImplementationOnce(async () => {
    void runtime.reconcile("worker");
    void runtime.reconcile("worker");
    return { workstream: ws, workers: [], prReviewWake: true };
  });
  await runtime.reconcile();
  expect(host.health).toHaveBeenCalledTimes(2);
  expect(host.dispatch).toHaveBeenCalledOnce();
});

it("retries only a verified capacity refusal and holds an uncertain launch across restart", async () => {
  const { host, runtime } = fixture();
  host.dispatch.mockResolvedValueOnce({ status: "deferred" }).mockRejectedValueOnce(new Error("lost ack"));
  await runtime.reconcile();
  await expect(runtime.reconcile()).rejects.toThrow("lost ack");
  await new ReviewRuntime(binding, host).reconcile();
  expect(host.dispatch).toHaveBeenCalledTimes(2);
  expect(python("with r.ledger() as db: print(db.execute('select state from heads').fetchone()[0])")).toBe("reserved");
});

it("rejects changed authority before sending work and refuses stale generations on rollback", async () => {
  const { host, runtime } = fixture();
  host.health.mockImplementationOnce(async () => {
    host.current.mockReturnValue(false);
    return { workstream: ws, workers: [], prReviewWake: true };
  });
  await expect(runtime.reconcile()).rejects.toThrow("no longer owns");
  python("r._transfer_review_writer('test','ws',1,'coordinator')");
  host.current.mockReturnValue(true);
  await expect(runtime.reconcile()).rejects.toThrow("incomplete");
  expect(host.dispatch).not.toHaveBeenCalled();
  expect(calls()).toEqual([""]);
});

it("releases the lock and keeps the claim when a dispatch callback never answers", async () => {
  const { host } = fixture();
  const dispatch = vi.fn(async (_fields: Record<string, unknown>, _signal: AbortSignal) =>
    new Promise<object>(() => {}));
  const runtime = new ReviewRuntime(binding, { ...host, dispatch }, 1800);
  await expect(runtime.reconcile()).rejects.toThrow("interrupted");
  expect(dispatch).toHaveBeenCalledOnce();
  expect(dispatch.mock.calls[0]![1].aborted).toBe(true);
  await new ReviewRuntime(binding, host).reconcile();
  expect(host.dispatch).not.toHaveBeenCalled();
  expect(python("with r.ledger() as db: print(db.execute('select state from heads').fetchone()[0])")).toBe("reserved");
}, 10000);

it("keeps valid PRs moving despite duplicates or bad metadata on an unrelated PR", async () => {
  const { host, runtime } = fixture();
  pulls([pull, { ...pull, number: 2, head: null }]);
  await expect(runtime.reconcile()).rejects.toThrow("incomplete");
  expect(host.dispatch).toHaveBeenCalledOnce();
  python("with r.ledger() as db: db.execute(\"update heads set state='ready',body='No findings'\")");
  const other = { ...pull, number: 3 };
  pulls([pull, other, other]);
  await expect(runtime.reconcile()).rejects.toThrow("incomplete");
  expect(calls().filter(s => s.includes("POST"))).toHaveLength(1);
  pulls([pull]);
  expect(await runtime.reconcile()).toMatchObject({ baseline: true, limited: false });
});

it("reconciles all 101 pulls including a saved verdict beyond the inventory bound", async () => {
  const { host, runtime } = fixture();
  const initial = await runtime.reconcile();
  python("with r.ledger() as db: db.execute(\"update heads set state='ready',body='No findings'\")");
  pulls([...Array.from({ length: 100 }, (_, i) => ({ ...pull, number: i + 2 })), pull]);
  const full = await runtime.reconcile();
  expect(full).toMatchObject({ limited: true, open: 101, fingerprint: initial.fingerprint, counts: {} });
  expect(calls().filter(s => s.includes("POST"))).toHaveLength(1);
  expect(host.dispatch).toHaveBeenCalledOnce();
  pulls([{ ...pull, draft: true }]);
  expect(await runtime.reconcile()).toMatchObject({ counts: { "ready-to-draft": 1 } });
});

it("stores a complete snapshot before a failed dispatch and waits for a poll after failure", async () => {
  const { host, runtime } = fixture();
  host.dispatch.mockImplementationOnce(async () => {
    void runtime.reconcile("worker");
    throw Error("lost response");
  });
  await expect(runtime.reconcile()).rejects.toThrow("lost response");
  expect(host.health).toHaveBeenCalledOnce();
  pulls([{ ...pull, draft: true }]);
  expect(await runtime.reconcile()).toMatchObject({ baseline: false, counts: { "ready-to-draft": 1 } });
  expect(host.dispatch).toHaveBeenCalledOnce();
});

it("recovers from invalid JSON in the diagnostic snapshot without resetting a ticket", async () => {
  const { host, runtime } = fixture();
  await runtime.reconcile();
  python("with r.ledger() as db: db.execute(\"update review_inventory set snapshot='{'\")");
  expect(await runtime.reconcile()).toMatchObject({ baseline: true, counts: {} });
  expect((await runtime.reconcile()).baseline).toBe(false);
  expect(host.dispatch).toHaveBeenCalledOnce();
});

it("rejects a different workstream even when the ID matches", async () => {
  const { host, runtime } = fixture();
  host.health.mockResolvedValueOnce({ workstream: { ...ws, name: "other" }, workers: [], prReviewWake: true });
  await expect(runtime.reconcile()).rejects.toThrow("incomplete");
  expect(host.dispatch).not.toHaveBeenCalled();
  expect(calls()).toEqual([""]);
});

it("rejects malformed and duplicate completion frames from a synthetic helper", async () => {
  const { host, runtime } = fixture();
  const done = { done: true, fingerprint: "a".repeat(64), baseline: true, limited: false, counts: {}, open: 1 };
  for (const frames of [[done, done], [{ ...done, fingerprint: "bad" }], [{ ...done, counts: [] }],
    [{ ...done, counts: { opened: -1 } }], [{ ...done, counts: { invalid: 1 } }]]) {
    writeFileSync(join(home, "python3"), "#!/bin/sh\nread -r binding\ncat <<'EOF'\n" +
      frames.map(f => JSON.stringify(f)).join("\n") + "\nEOF\n", { mode: 0o700 });
    await expect(runtime.reconcile()).rejects.toThrow(/inventory|frame/);
  }
  expect(host.health).not.toHaveBeenCalled();
});

it("terminates a helper that stalls before sending any requests", async () => {
  const { host } = fixture();
  writeFileSync(join(home, "python3"), "#!/bin/sh\nexec sleep 30\n", { mode: 0o700 });
  await expect(new ReviewRuntime(binding, host, 100).reconcile()).rejects.toThrow("incomplete");
  expect(host.health).not.toHaveBeenCalled();
});

it("keeps an unconfirmed stopped reviewer reserved in server mode", async () => {
  const { host, runtime } = fixture();
  await runtime.reconcile();
  const label = host.dispatch.mock.calls[0]![0].label;
  const stale = { ...host, health: async () => ({ workstream: ws, prReviewWake: true,
    workers: [{ id: "reviewer", label, status: "stopped" }] }) };
  await new ReviewRuntime(binding, stale).reconcile();
  expect(host.dispatch).toHaveBeenCalledOnce();
  expect(python("with r.ledger() as db: print(db.execute('select state from heads').fetchone()[0])")).toBe("reserved");
});

it("runs the Python writer against the registry board without a coordinator and delivers all findings", async () => {
  const { serverReviewHost } = await import("../server/serverReviewHost.ts");
  const { Registry } = await import("../server/registry.ts");
  const { herdrView, view } = await import("./helpers.ts");
  const registry = new Registry(":memory:");
  try {
    const db = registry.getDatabase();
    db.exec("INSERT INTO workstreams(id,name,created_at) VALUES('ws','Agent Manager',1);" +
      "INSERT INTO ideas(id,workstream_id,name,created_at,updated_at) VALUES('source','ws','Idea',1,1)");
    const app = view({ key: "codex-app:owner", source: "codex-app", kind: "codex",
      id: "owner", app: { id: "owner", model: null }, ideaId: "source" });
    const worker = { ...herdrView("p", "agy", "session"), id: "worker", ideaId: "source" };
    const ctx = { registry, agents: [app, worker], parentOf: new Map(), now: Date.now, prompt: vi.fn(),
      queuedReviewWork: () => [], liveAgentSession: async () => "session", workstreams: [{ ...ws, mainId: null, threadIds: [app.id] }] };
    const sent: { id: string; text: string }[] = [];
    let launches = 0;
    const host = serverReviewHost(binding, {
      context: () => ctx, current: () => binding,
      dispatch: async (_, job, guard) => {
        expect(job).toMatchObject({ idea: "source", reviewAuthor: "codex", reviewImplementer: "worker" });
        guard();
        launches++;
        return { decision: "new-slot", agent: "reviewer" };
      },
      send: async (_, target, text, guard) => {
        guard();
        sent.push({ id: target.id, text });
        registry.logMessage({ from_agent_id: null, to_agent_id: target.id, text, via: "am", sent_at: 1,
          outcome: "submitted", error: null });
        return "delivered";
      },
    });
    const runtime = new ReviewRuntime(binding, host);
    await runtime.reconcile();
    expect(launches).toBe(1);
    python("with r.ledger() as db: db.execute(\"update heads set state='ready',body=?\",('Actionable findings\\n[P2] ' + 'x'*21000 + ' last finding',))");
    await runtime.reconcile("worker");
    await runtime.reconcile();
    expect(launches).toBe(1);
    expect(sent.filter(m => m.id === "owner")).toHaveLength(3);
    expect(sent.filter(m => m.id === "worker")).toEqual([{ id: "worker", text: expect.stringContaining("x".repeat(21000) + " last finding") }]);
    expect(calls().filter(c => c.includes("POST"))).toHaveLength(1);
  } finally { registry.close(); }
}, 20_000);
