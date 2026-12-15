import { spawnSync, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { Registry } from "../server/registry.ts";
import { prepareGeneration } from "../server/offlineMachineRegistry.ts";
import { backupRegistry } from "../server/registryBackup.ts";
import { HubStore } from "../server/hubStore.ts";
import { checkpointDigest, handoffFields, verifyCheckpoint } from "../server/relayCheckpoint.ts";

const note = { task: "Fix import", done: "Found duplicate", next: "Run retry fixture", findings: "Line 2 repeats",
  evidence: "test/retry.ts", decisions: "Which key?", constraints: "No production runs" };

it("checks each checkpoint field and both path lists independently of JSON property order", () => {
  const manifest = { base: "a", revision: "b", relayRef: "refs/relay/r", changed: ["one"],
    skipped: [{ path: "local", reason: "private" }], handoff: note };
  const checkpointSha256 = checkpointDigest(manifest);
  const report = { ...manifest, checkpointSha256 };
  expect(verifyCheckpoint({ ...report, handoff: Object.fromEntries(Object.entries(note).reverse()) })).toBe(checkpointSha256);
  for (const key of Object.keys(note)) {
    expect(() => verifyCheckpoint({ ...report, handoff: { ...note, [key]: "other" } })).toThrow();
    expect(() => handoffFields({ ...note, [key]: " " })).toThrow();
  }
  expect(() => verifyCheckpoint({ ...report, changed: [] })).toThrow();
  expect(() => verifyCheckpoint({ ...report, skipped: [] })).toThrow();
  expect(() => verifyCheckpoint({ ...report, handoff: { ...note, extra: "other" } })).toThrow();
  expect(() => verifyCheckpoint(manifest)).toThrow();
  expect(verifyCheckpoint({})).toBeUndefined();
});

const modes = typeof DatabaseSync.prototype.deserialize === "function" && typeof DatabaseSync.prototype.serialize === "function"
  ? [false, true] : [false];

it.each(modes)("binds acknowledgment to the checkout, chat, checkpoint and generation (directory=%s)", async indexed => {
  const home = mkdtempSync(join(tmpdir(), "relay-confirm-"));
  const tree = randomUUID(), idea = randomUUID(), transfer = randomUUID(), chat = randomUUID();
  const pane = "codex-app:" + chat;
  const source = join(home, "source"), dest = join(home, "dest"), checkout = join(home, "checkout");
  const report = join(home, "report"), receipt = join(home, "receipt"), ack = join(home, "ack");
  const env = { HOME: home, PATH: process.env.PATH };
  const git = (...args: string[]) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgSign=false",
    "-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], { cwd: home, env, stdio: "pipe" });
  const call = (helper: string, args: string[], cwd = home, thread?: string) => {
    const result = spawnSync(process.execPath, [resolve("scripts/hub-relay-" + helper + ".ts"), ...args],
      { cwd, env: { ...env, ...(thread && { CODEX_THREAD_ID: thread }) }, encoding: "utf8", timeout: 5000,
        input: JSON.stringify({ ...note, unrelated: "private-fixture" }) });
    expect(result.error).toBeUndefined();
    expect(result.stdout + result.stderr).not.toContain("private-fixture");
    return result;
  };
  const owner = (op: string, ...args: string[]) => call("owner", [op, tree, ...args]);
  const ok = (result: ReturnType<typeof call>) => {
    expect(result.status, result.stderr).toBe(0);
    return JSON.parse(result.stdout);
  };
  const save = (file: string, value: unknown) => writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
  try {
    git("init","-b","topic",source);
    git("-C",source,"commit","--allow-empty","-m","base");
    git("clone","--no-hardlinks",source,dest);
    writeFileSync(join(source,"change"),"fixture");
    const manifest = ok(call("snapshot", ["--handoff", source]));
    expect(manifest.handoff).toEqual(note);
    save(report, manifest);
    git("-C",source,"push",dest,manifest.revision + ":" + manifest.relayRef);
    ok(owner("register", idea, "laptop"));
    ok(owner("bind","0","laptop","codex-app:sender"));
    const begin = () => owner("begin", transfer, "0", "laptop", "hub", report);
    ok(begin());
    const receive = (op = "receive") => call("snapshot",[op, report, checkout, dest, transfer]);
    const tampered = { ...manifest, handoff: { ...note, decisions: "different" } };
    save(report, tampered);
    expect(receive().status).toBe(1);
    expect(existsSync(checkout)).toBe(false);
    save(report, manifest);
    const checked = ok(receive());
    expect(checked.checkpointSha256).toBe(manifest.checkpointSha256);
    save(report, { ...tampered, checkpointSha256: checkpointDigest(tampered) });
    expect(begin().status).toBe(1);
    expect(receive("recover").status).toBe(1);
    save(report, manifest);
    expect(ok(receive("recover"))).toEqual(checked);
    const accept = () => owner("accept", transfer, "hub", receipt, pane);
    const dir = join(home, ".config", "agent-manager", "hub");
    const hub = new HubStore(join(dir,"devices.db"));
    try {
      const token = hub.enroll("hub");
      if (indexed) {
        hub.enroll("laptop");
        const db = join(home, "synthetic.db");
        const registry = new Registry(db, { cacheFile: ":memory:" });
        try { registry.getDatabase().exec("PRAGMA journal_mode=DELETE"); } finally { registry.close(); }
        chmodSync(db, 0o600);
        const backup = await backupRegistry(db, join(home, "backup"));
        hub.configureDirectory(prepareGeneration(backup.backupDir, backup.sha256, "laptop", join(home, "zero")));
      }
      const poll = () => hub.poll(token,[{ pane, session: chat, provider: "codex-app", status: "recent", revision: "r" }],[],()=>false);
      poll();
      save(receipt, { ...checked, checkpointSha256: undefined });
      expect(accept().status).toBe(1);
      expect(ok(owner("status")).writableMachine).toBeNull();
      save(receipt, checked);
      const { confirmation } = ok(accept());
      expect(confirmation).toMatchObject({ transferId: transfer, confirmedAt: null, checkpointSha256: manifest.checkpointSha256 });
      expect(ok(accept()).confirmation).toEqual(confirmation);
      const reply = (thread?: string, cwd = checkout) =>
        call("snapshot", ["acknowledge", report, transfer, confirmation.challenge], cwd, thread);
      expect(reply().status).toBe(1);
      expect(reply(chat, source).status).toBe(1);
      const confirm = () => owner("confirm", transfer, "hub", ack);
      save(ack, ok(reply(randomUUID())));
      expect(confirm().status).toBe(1);
      const actual = ok(reply(chat));
      for (const key of Object.keys(actual)) {
        save(ack, { ...actual, [key]: "wrong" });
        expect(confirm().status, key).toBe(1);
      }
      save(ack, actual);
      hub.poll(token,[],[],()=>false);
      expect(confirm().status).toBe(1);
      expect(ok(owner("status")).confirmation.confirmedAt).toBeNull();
      poll();
      if (indexed) {
        hub["db"].exec("UPDATE directory_hub_report_cursors SET received=received-1");
        expect(confirm().status).toBe(1);
        poll();
      }
      const saved = ok(confirm()).confirmation;
      expect(saved.confirmedAt).toBeGreaterThan(0);
      expect(ok(confirm()).confirmation).toEqual(saved);
      expect(ok(owner("status")).confirmation).toEqual(saved);
      const back = randomUUID();
      expect(ok(owner("begin", back,"1","hub","laptop",report)).confirmation).toBeUndefined();
      expect(confirm().status).toBe(1);
      expect(ok(owner("cancel",back,"hub")).confirmation).toBeUndefined();
      expect(confirm().status).toBe(1);
      expect(ok(accept()).confirmation).toBeUndefined();
      const ledger = readFileSync(join(dir,"relay-owners.db"));
      for (const privateText of [...Object.values(note), checkout]) expect(ledger.includes(privateText)).toBe(false);
    } finally { hub.close(); }
  } finally { rmSync(home, { recursive: true, force: true }); }
}, 30000);
