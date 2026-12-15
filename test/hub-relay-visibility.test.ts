import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("../server/open.ts", () => ({ openTarget: vi.fn(), openOnMac: vi.fn(), openAgyChat: vi.fn() }));

let home: string;
let db: DatabaseSync;
const host = "example.test.ts.net", machine = "hub", token = "amd_" + "a".repeat(64);
const enrollment = { host, machine, token };
const id = randomUUID(), other = randomUUID(), user = randomUUID();
const pane = "codex-app:" + id;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "relay-select-"));
  vi.stubEnv("HOME", home);
  vi.resetModules();
  mkdirSync(join(home, ".codex"));
  writeFileSync(join(home, "device"), token, { mode: 0o600 });
  db = new DatabaseSync(join(home, ".codex", "state_5.sqlite"));
  db.exec(`CREATE TABLE threads(id TEXT PRIMARY KEY,cwd TEXT,title TEXT,name TEXT,model TEXT,updated_at_ms INTEGER,
    updated_at INTEGER,agent_nickname TEXT,source TEXT,archived INTEGER,thread_source TEXT,originator TEXT);
    CREATE TABLE thread_spawn_edges(child_thread_id TEXT);`);
  for (const thread of [id, other, user]) {
    db.prepare("INSERT INTO threads VALUES (?, '/private', 'secret', NULL, NULL, ?, 1, NULL, 'vscode', 0, ?, 'Codex Desktop')")
      .run(thread, thread === user ? Date.now() : 1000, thread === user ? "user" : "agent_created_thread");
  }
});
afterEach(() => {
  db.close();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

function select(include: boolean, thread = id) {
  return spawnSync(process.execPath, ["scripts/hub-node.ts", host, machine, join(home, "device"),
    include ? "--include-relay" : "--exclude-relay", thread], { encoding: "utf8", timeout: 4000 });
}

it("requires a local decision for this exact enrollment even with network lookup hints", async () => {
  const { relayChats } = await import("../server/hubRelayVisibility.ts");
  const { readCodexReportThreads } = await import("../server/sources/codexApp.ts");
  const report = (scope = enrollment) => readCodexReportThreads(Date.now(), 60000,
    new Set([id, other]), relayChats(scope)).map(a => a.app!.id).sort();
  expect(report()).toEqual([user]);
  for (let i = 0; i < 2; i++) {
    const result = select(true);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout + result.stderr).not.toContain(token);
  }
  expect(report()).toEqual([user, id].sort());
  for (const change of [{ host: "other.test.ts.net" }, { machine: "cpu" }, { token: "amd_" + "b".repeat(64) }])
    expect(report({ ...enrollment, ...change })).toEqual([user]);
  expect(select(false).status).toBe(0);
  expect(select(false).status).toBe(0);
  expect(report()).toEqual([user]);
});

it("excludes child, archived, guardian, subagent and non-desktop records even after selection", async () => {
  const { readCodexReportThreads, isCodexRelayThread } = await import("../server/sources/codexApp.ts");
  expect(select(true).status).toBe(0);
  expect(select(true, user).status).not.toBe(0);
  for (const statement of ["archived=1", "originator='cli'", "source='exec'", "agent_nickname='child'",
    "thread_source='guardian_review'", "thread_source='subagent'"]) {
    db.prepare("UPDATE threads SET " + statement + " WHERE id=?").run(id);
    expect(isCodexRelayThread(id)).toBe(false);
    expect(readCodexReportThreads(Date.now(), 60000, new Set([id]), new Set([id])).map(v => v.app!.id)).toEqual([user]);
    db.prepare(`UPDATE threads SET archived=0, originator='Codex Desktop', source='vscode',
      agent_nickname=NULL, thread_source='agent_created_thread' WHERE id=?`).run(id);
  }
  db.prepare("INSERT INTO thread_spawn_edges VALUES (?)").run(id);
  expect(select(true).status).not.toBe(0);
  expect(readCodexReportThreads(Date.now(), 60000, new Set([id]), new Set([id])).map(v => v.app!.id)).toEqual([user]);
  expect(select(false).status).toBe(0);
});

it("ignores unsafe markers without following or deleting symlinks", async () => {
  const { relayChats } = await import("../server/hubRelayVisibility.ts");
  expect(select(true).status).toBe(0);
  const dir = join(home, ".config", "agent-manager", "node");
  const scope = join(dir, readdirSync(dir)[0]!);
  chmodSync(join(scope, id), 0o644);
  expect(relayChats(enrollment).size).toBe(0);
  chmodSync(join(scope, id), 0o600);
  symlinkSync(join(home, "device"), join(scope, other));
  expect(relayChats(enrollment).size).toBe(0);
  expect(select(false, other).status).not.toBe(0);
  expect(readdirSync(scope)).toContain(other);
});

it("withdraws the chat before command execution if removed while a poll is in flight", async () => {
  const { syncDevice } = await import("../server/hubSync.ts");
  const { ReceiptBuffer } = await import("../server/hubReceipts.ts");
  const buffer = new ReceiptBuffer(host, machine, token);
  const io = { list: async () => [], send: vi.fn(), read: vi.fn(), screen: vi.fn(), approvals: false,
    stop: vi.fn(), approve: vi.fn() };
  const command = randomUUID();
  try {
    expect(select(true).status).toBe(0);
    await syncDevice({ ...enrollment, buffer, desktop: true, results: false, io }, async (_, input) => {
      const body = JSON.parse(String(input?.body));
      const agent = body.agents.find((a: { pane: string }) => a.pane === pane);
      expect(agent).toBeDefined();
      expect(JSON.stringify(body)).not.toMatch(/secret|private/);
      expect(select(false).status).toBe(0);
      return Response.json({ machine, commands: [{ ...agent, id: command, action: "open" }] });
    });
    expect(buffer.pending()).toEqual([{ id: command, result: "stale" }]);
  } finally { buffer.close(); }
});

it("prioritizes an old selected chat under the report cap without displacing waiting lookups", async () => {
  const { syncDevice } = await import("../server/hubSync.ts");
  const { ReceiptBuffer } = await import("../server/hubReceipts.ts");
  const buffer = new ReceiptBuffer(host, machine, token);
  const io = { list: async () => [], send: vi.fn(), read: vi.fn(), screen: vi.fn(), approvals: false,
    stop: vi.fn(), approve: vi.fn() };
  try {
    const add = db.prepare("INSERT INTO threads VALUES (?, '', '', NULL, NULL, ?, 0, NULL, NULL, 0, 'user', 'Codex Desktop')");
    db.exec("BEGIN");
    for (let i = 0; i < 256; i++) add.run("fresh" + i, Date.now() + i);
    db.exec("COMMIT");
    expect(select(true).status).toBe(0);
    const session = { ...enrollment, buffer, desktop: true, results: false, io };
    for (const withHint of [false, true]) {
      await syncDevice(session, async (_, input) => {
        const { agents } = JSON.parse(String(input?.body));
        expect(agents).toHaveLength(256);
        expect(agents[withHint ? 1 : 0].pane).toBe(pane);
        if (withHint) expect(agents[0].pane).toBe("codex-app:" + user);
        return Response.json({ machine, commands: [], lookup: ["codex-app:" + user] });
      });
    }
  } finally { buffer.close(); }
});

it("revalidates local selection on peer delivery after the device poll", async () => {
  const { syncDevice } = await import("../server/hubSync.ts");
  const { ReceiptBuffer } = await import("../server/hubReceipts.ts");
  const buffer = new ReceiptBuffer(host, machine, token);
  const peerBuffer = new ReceiptBuffer(host, machine, token, join(home, "peer"));
  const io = { list: async () => [], send: vi.fn(), read: vi.fn(), screen: vi.fn(), approvals: false,
    stop: vi.fn(), approve: vi.fn() };
  const message = { id: randomUUID(), pane, wake: false, text: "synthetic", sourceName: "fixture",
    sourceIdea: randomUUID(), chain: null, noReply: true };
  try {
    expect(select(true).status).toBe(0);
    await syncDevice({ ...enrollment, buffer, peerBuffer, desktop: true, results: false, io }, async (url, input) => {
      if (String(url).endsWith("/device/poll")) return Response.json({ machine, commands: [] });
      expect(JSON.parse(String(input?.body)).panes).toContain(pane);
      expect(select(false).status).toBe(0);
      return Response.json({ machine, messages: [message], lookup: [] });
    });
    expect(peerBuffer.pending()).toEqual([{ id: message.id, result: "stale" }]);
  } finally { buffer.close(); peerBuffer.close(); }
});

it("rejects invalid selection commands and enforces the limit when writing and reading", async () => {
  const { relayChats, selectRelayChat } = await import("../server/hubRelayVisibility.ts");
  for (const args of [["--include-relay", "../not-a-uuid"], ["--include-relay", id, "--desktop"],
    ["--desktop", "--exclude-relay", id], ["--exclude-relay"]]) {
    const result = spawnSync(process.execPath, ["scripts/hub-node.ts", host, machine, join(home, "device"), ...args],
      { env: { ...process.env, HOME: home }, encoding: "utf8", timeout: 4000 });
    expect(result.status).toBe(2);
    expect(result.stderr).not.toContain(token);
  }
  expect(relayChats(enrollment).size).toBe(0);
  for (let i = 0; i < 256; i++) selectRelayChat(enrollment, randomUUID(), true);
  expect(relayChats(enrollment).size).toBe(256);
  expect(() => selectRelayChat(enrollment, id, true)).toThrow("Remove unused");
  const dir = join(home, ".config", "agent-manager", "node");
  writeFileSync(join(dir, readdirSync(dir)[0]!, id), "", { mode: 0o600 });
  expect(relayChats(enrollment).size).toBe(0);
});
