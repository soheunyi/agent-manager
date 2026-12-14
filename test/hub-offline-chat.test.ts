import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { HubAgent } from "../shared/hubProtocol.ts";
import { HubStore } from "../server/hubStore.ts";

const hour = 3600000;
const phone = randomUUID();
const machine = "laptop";
const host = "fixture.tail.ts.net";
const mocks = vi.hoisted(() => ({ direct: vi.fn(async () => false), wake: vi.fn(async () => {}) }));
vi.mock("../server/codexDirect.ts", () => ({ sendCodexDirect: mocks.direct }));
vi.mock("../server/desktopNotice.ts", () => ({ wakeBufferedPhoneMail: mocks.wake }));
vi.mock("../server/sources/agyApp.ts", () => ({ readAgyAppConversations: () => [] }));

let home: string;
let hub: HubStore;
let now: number;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "am-offline-chat-"));
  vi.stubEnv("HOME", home);
  vi.resetModules();
  now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  hub = new HubStore(":memory:");
});
afterEach(() => {
  hub.close();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

async function fixture() {
  const { CODEX_STATE_DB } = await import("../server/sources/codexApp.ts");
  const { CLAUDE_SESSIONS_DIR } = await import("../server/sources/claudeApp.ts");
  const { mailFile } = await import("../server/hubMail.ts");
  for (const file of [CODEX_STATE_DB, CLAUDE_SESSIONS_DIR, mailFile]) expect(file.startsWith(home + "/")).toBe(true);
  fs.mkdirSync(path.dirname(CODEX_STATE_DB), { recursive: true });
  fs.mkdirSync(CLAUDE_SESSIONS_DIR, { recursive: true });
  const db = new DatabaseSync(CODEX_STATE_DB);
  try {
    db.exec(`CREATE TABLE threads(id TEXT, cwd TEXT, title TEXT, name TEXT, model TEXT, updated_at_ms INTEGER,
      updated_at INTEGER, agent_nickname TEXT, source TEXT, archived INTEGER, thread_source TEXT, originator TEXT);
      CREATE TABLE thread_spawn_edges(child_thread_id TEXT, parent_thread_id TEXT, status TEXT);
      INSERT INTO thread_spawn_edges VALUES ('child', 'other', 'open');`);
    const insert = db.prepare("INSERT INTO threads VALUES (?, '/private', 'private', NULL, NULL, ?, 0, NULL, NULL, ?, 'user', ?)");
    for (const id of ["demo", "older", "archived", "child", "cli"]) {
      insert.run(id, now - (id === "demo" ? 23 : 30) * hour, Number(id === "archived"), id === "cli" ? "cli" : "Codex Desktop");
    }
  } finally { db.close(); }
  const claude = (activity: number) => fs.writeFileSync(path.join(CLAUDE_SESSIONS_DIR, "local_demo.json"),
    JSON.stringify({ sessionId: "demo", cliSessionId: "claude-hook", lastActivityAt: activity }));
  claude(now - 23 * hour);
  const { ReceiptBuffer } = await import("../server/hubReceipts.ts");
  const { syncDevice } = await import("../server/hubSync.ts");
  const token = hub.enroll(machine);
  hub.grant(phone, machine);
  const io = { list: async () => [], read: vi.fn(), send: vi.fn(), stop: vi.fn(), approve: vi.fn(), screen: vi.fn(), approvals: false };
  const buffer = new ReceiptBuffer(host, machine, token);
  const reporter = { host, machine, token, io, buffer, desktop: true, results: false };
  const view = () => hub.view(phone, now)[0]!;
  let active = true;
  const replies: ReturnType<HubStore["poll"]>[] = [];
  const poll = (afterClaim?: () => void) => syncDevice(reporter, async (_, init) => {
    const { agents, receipts } = JSON.parse(String(init?.body));
    const response = hub.poll(token, agents, receipts, () => active, now, machine);
    replies.push(response);
    if (response.commands.length) afterClaim?.();
    return Response.json(response);
  });
  const queue = (provider: string) => {
    const target = view().agents.find(a => a.provider === provider)!;
    hub.queue(phone, machine, { ...target, id: randomUUID(), action: "send", text: "private instruction" }, now);
  };
  return { view, queue, poll, buffer, claude, replies, revoke: () => { active = false; } };
}

it.each(["codex", "claude"])("delivers to an unchanged %s chat that aged out offline, then forgets the exception", async app => {
  const { poll, view, queue, replies, buffer } = await fixture();
  try {
    await poll();
    expect(view().agents).toHaveLength(2);
    now += 2 * hour;
    expect(view().offline).toBe(true);
    queue(app + "-app");
    await poll();
    expect(replies.at(-1)).toEqual({ machine, commands: [], lookup: [app + "-app:demo"] });
    expect(view().agents).toEqual([]);
    await poll();
    expect(view().agents.map(a => a.pane)).toEqual([app + "-app:demo"]);
    await poll();
    expect(view().recent[0]?.state).toBe("buffered");
    expect(view().agents).toEqual([]);
    expect(mocks.wake).toHaveBeenCalledTimes(1);
    const hook = () => execFileSync(process.execPath, ["scripts/inbox-hook.ts", app], {
      env: { HOME: home }, encoding: "utf8", input: JSON.stringify({ session_id: app === "claude" ? "claude-hook" : "demo" }),
    });
    expect(JSON.parse(hook()).hookSpecificOutput.additionalContext).toContain("private instruction");
    expect(hook()).toBe("");
  } finally { buffer.close(); }
});

it.each(["revoke", "expire", "change", "change after claim"])("rechecks before delivery after a lookup: %s", async reason => {
  const { poll, view, queue, revoke, claude, buffer } = await fixture();
  try {
    await poll();
    now += 2 * hour;
    queue("claude-app");
    await poll();
    if (reason === "revoke") revoke();
    if (reason === "expire") now += 24 * hour;
    if (reason === "change") claude(now);
    await poll(() => claude(now));
    await poll();
    expect(view().recent[0]?.state).toBe(reason === "revoke" ? "revoked" : reason === "expire" ? "expired" : "stale");
    expect(mocks.wake).not.toHaveBeenCalled();
  } finally { buffer.close(); }
});

it("never includes archived, child or non-desktop Codex sessions even by ID", async () => {
  const { buffer } = await fixture();
  try {
    const { desktopViews } = await import("../server/hubDesktop.ts");
    now += 2 * hour;
    const lookup = new Set(["archived", "child", "cli", "older"].map(id => "codex-app:" + id));
    expect((await desktopViews(now, lookup)).map(v => v.app?.id)).toEqual(["older"]);
  } finally { buffer.close(); }
});

it("scopes missing chat lookups to a machine and stops after revocation, expiry or grant removal", () => {
  const device = hub.enroll(machine);
  const other = hub.enroll("cpu");
  hub.grant(phone, machine);
  const agent: HubAgent = { provider: "codex-app", pane: "codex-app:x", session: "x", revision: "v1", status: "recent" };
  for (const reason of ["expire", "revoke", "remove"]) {
    hub.poll(device, [agent], [], () => true, now);
    hub.queue(phone, machine, { ...agent, id: randomUUID(), action: "send", text: "private" }, now);
    expect(hub.poll(other, [], [], () => true, now).lookup).toBeUndefined();
    expect(hub.poll(device, [], [], () => true, now).lookup).toEqual([agent.pane]);
    if (reason === "expire") now += 24 * hour;
    if (reason === "remove") hub.revoke(machine, phone);
    expect(hub.poll(device, [], [], () => reason !== "revoke", now)).toEqual({ machine, commands: [] });
  }
});

it("discards a stale lookup after sleep and reacquires it from the hub", async () => {
  const { queue, poll, view, buffer } = await fixture();
  try {
    await poll();
    now += 2 * hour;
    queue("claude-app");
    await poll();
    now += 30000;
    await poll();
    expect(view().agents).toEqual([]);
    expect(view().recent[0]?.state).toBe("waiting");
    await poll();
    expect(view().recent[0]?.state).toBe("claimed");
  } finally { buffer.close(); }
});

it("prioritizes waiting sessions within the desktop budget and keeps the 256-agent limit", async () => {
  const { queue, poll, view, buffer } = await fixture();
  try {
    await poll();
    now += 2 * hour;
    queue("codex-app");
    const { CODEX_STATE_DB } = await import("../server/sources/codexApp.ts");
    const db = new DatabaseSync(CODEX_STATE_DB);
    try {
      const add = db.prepare("INSERT INTO threads VALUES (?, '', '', NULL, NULL, ?, 0, NULL, NULL, 0, 'user', 'Codex Desktop')");
      db.exec("BEGIN");
      for (let i = 0; i < 256; i++) add.run("fresh" + i, now);
      db.exec("COMMIT");
    } finally { db.close(); }
    await poll();
    expect(view().agents).toHaveLength(256);
    expect(view().recent[0]?.state).toBe("waiting");
    await poll();
    expect(view().agents).toHaveLength(256);
    expect(view().agents[0]?.pane).toBe("codex-app:demo");
    expect(mocks.direct).toHaveBeenCalledExactlyOnceWith("demo", "private instruction");
  } finally { buffer.close(); }
});
