import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { relayOwnerCommand } from "../scripts/hub-relay-owner.ts";
import { HubStore } from "../server/hubStore.ts";

const scratch: string[] = [];
afterEach(() => {
  for (const home of scratch.splice(0)) rmSync(home, { recursive: true, force: true });
});

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "chat-check-"));
  scratch.push(home);
  const dir = join(home, ".config", "agent-manager", "hub");
  const idea = randomUUID(), tree = randomUUID(), id = randomUUID();
  const base = [idea, "laptop", "hub"], target = [tree, id, "codex-app:next"];
  const check = (...args: string[]) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, ["scripts/check-relay-chat.ts", ...args], {
      encoding: "utf8", env: { HOME: home }, timeout: 5000,
    });
    expect(stdout + stderr).not.toContain("private fixture");
    expect(stdout + stderr).not.toContain(home);
    return { status, result: stdout ? JSON.parse(stdout) : undefined, stderr };
  };
  return { home, dir, idea, tree, id, base, target, check };
}

it("never creates a missing hub or initializes an empty ownership database", () => {
  const { home, dir, base, check } = fixture();
  expect(check(...base).status).toBe(2);
  expect(readdirSync(home)).toEqual([]);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "relay-owners.db");
  writeFileSync(file, "");
  expect(check(...base).status).toBe(2);
  expect(readdirSync(dir)).toEqual(["relay-owners.db"]);
  expect(readFileSync(file)).toHaveLength(0);
  expect(check(...base, "invalid").stderr).toContain("Usage");
  expect(check(...base, "--phone", "private fixture").status).toBe(2);
});

it("checks enrollment, exact reported chat, pending direction and grant without changing the transfer", () => {
  const { home, dir, idea, tree, id, base, target, check } = fixture();
  mkdirSync(dir, { recursive: true });
  const relayFile = join(dir, "relay-owners.db"), file = join(dir, "devices.db");
  const registry = join(dir, "..", "registry.db");
  const owners = new DatabaseSync(relayFile), store = new HubStore(file, { relayFile });
  const phones = new DatabaseSync(registry);
  try {
    const phone = randomUUID();
    phones.exec("CREATE TABLE phone_credentials (id TEXT, revoked_at INTEGER)");
    phones.prepare("INSERT INTO phone_credentials VALUES (?,NULL)").run(phone);
    const inspect = (...args: string[]) => check(...base, ...args);
    const blocker = (reason: string, ...args: string[]) => {
      const { status, result } = inspect(...args);
      expect(status).toBe(1);
      expect(result.blockers).toContain(reason);
    };
    const report = { provider: "codex-app", pane: "codex-app:next", session: "next",
      status: "recent", revision: "r1", summary: "private fixture" } as const;
    const source = store.enroll("laptop");
    store.poll(source, [report], [], () => true);
    blocker("destination-not-enrolled");
    const hub = store.enroll("hub");
    blocker("destination-report-not-current");
    store.poll(hub, [], [], () => true);
    expect(inspect()).toMatchObject({ status: 0, result: { checkOnly: true, stage: "preview", active: null, owners: [] } });
    const own = (op: string, ...args: string[]) => relayOwnerCommand(owners, [op, tree, ...args]);
    own("register", idea, "laptop");
    own("bind", "0", "laptop", "codex-app:original");
    const path = join(home, "report");
    writeFileSync(path, JSON.stringify({ revision: "b".repeat(40), relayRef: "refs/relay/topic" }));
    own("begin", id, "0", "laptop", "hub", path);
    blocker("inspect-pending-transfer");
    blocker("receiving-chat-not-confirmed", ...target);
    store.poll(hub, [report], [], () => true, Date.now() - 45000);
    blocker("destination-report-not-current", ...target);
    store.poll(hub, [{ ...report, status: "stopped" }], [], () => true);
    blocker("receiving-chat-not-confirmed", ...target);
    store.poll(hub, [report], [], () => true);
    expect(check(idea, "hub", "laptop").result.blockers).toContain("wrong-source");
    blocker("pending-transfer-mismatch", tree, randomUUID(), report.pane);
    blocker("source-binding-mismatch", randomUUID(), id, report.pane);
    const grant = ["--phone", phone];
    blocker("phone-not-granted", ...target, ...grant);
    store.grant(phone, "hub");
    const files = () => [file, relayFile, registry].map(path => readFileSync(path));
    const before = files();
    const result = inspect(...target, ...grant);
    expect(result).toMatchObject({ status: 0, result: { stage: "before-acceptance", phoneRequested: true,
      active: { machine: "laptop", pane: "codex-app:original" }, owners: [{ worktree: tree, generation: 0, pending: id }], blockers: [] } });
    expect(JSON.stringify(result)).not.toContain(phone);
    expect(files()).toEqual(before);
    phones.exec("UPDATE phone_credentials SET revoked_at=1");
    blocker("phone-inactive", ...target, ...grant);
    const other = randomUUID();
    relayOwnerCommand(owners, ["register", other, randomUUID(), "hub"]);
    relayOwnerCommand(owners, ["bind", other, "0", "hub", report.pane]);
    blocker("chat-in-use", ...target);
    expect(own("status").writableMachine).toBeNull();
    own("cancel", id, "laptop");
    blocker("pending-transfer-mismatch", ...target);
  } finally {
    phones.close();
    store.close();
    owners.close();
  }
}, 15000);
