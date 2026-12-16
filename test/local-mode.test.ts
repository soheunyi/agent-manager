import { mkdtempSync, mkdirSync, chmodSync, rmSync, renameSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Registry } from "../server/registry.ts";
import { changeLocalMode, inspectStoppedMode, lockProfile, reserveModeAwareService, reserveServiceProfile, type ModeTarget } from "../server/registryWriter.ts";
import { herdrView } from "./helpers.ts";

let home: string;
let base: string;
let registry: string;
let writer: string;
let target: ModeTarget;
const ready = () => true;
const stage = (expectedEpoch = 0) => changeLocalMode({ op: "stage", target, expectedEpoch }, ready)!;
const activate = () => changeLocalMode({ op: "activate", expected: stage() }, ready)!;
function sql(file: string, statement: string) {
  const db = new DatabaseSync(file);
  try { db.exec(statement); } finally { db.close(); }
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "local-"));
  vi.stubEnv("HOME", home);
  for (const key of ["AM_HUB_MODE", "AM_REGISTRY", "AM_HUB_WORKSTREAMS_SHA256"]) vi.stubEnv(key, undefined);
  base = join(home, ".config/agent-manager");
  registry = join(base, "registry.db");
  writer = join(base, "writer/authority.db");
  reserveServiceProfile().close();
  const reg = new Registry(registry);
  try {
    const ws = reg.createWorkstream("Work");
    const worker = herdrView("p", "claude", "session");
    const id = reg.reconcile([worker], 10, true).get(worker.key)!.id;
    reg.setCoordinator(ws.id, id);
    target = { workstream: ws.id, coordinator: id, session: "session", pane: "p" };
  } finally { reg.close(); }
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

it("retains the original startup behavior by default, refuses legacy writers during a trial and fences rollback", () => {
  const idle = reserveModeAwareService();
  expect(idle.mode).toBeNull();
  expect(() => stage()).toThrow(/already active/);
  idle.db.close();
  const active = activate();
  expect(active.generation).toBe(1);
  expect(() => reserveServiceProfile()).toThrow(/pin/);
  expect(() => lockProfile(false)).toThrow(/pin/);
  const running = reserveModeAwareService();
  expect(running.mode).toEqual(active);
  expect(() => changeLocalMode({ op: "drain", expected: active }, ready)).toThrow(/already active/);
  running.db.close();
  expect(() => changeLocalMode({ op: "rollback", expected: active }, ready)).toThrow();
  const draining = changeLocalMode({ op: "drain", expected: active }, ready)!;
  const recovering = reserveModeAwareService();
  expect(recovering.mode?.phase).toBe("draining");
  recovering.db.close();
  expect(() => changeLocalMode({ op: "rollback", expected: draining }, () => false)).toThrow();
  expect(() => reserveServiceProfile()).toThrow();
  expect(changeLocalMode({ op: "rollback", expected: draining }, ready)).toBeNull();
  reserveServiceProfile().close();
  expect(() => stage(0)).toThrow();
  const next = stage(2);
  expect(next.generation).toBe(3);
  expect(next.instance).not.toBe(active.instance);
  expect(() => changeLocalMode({ op: "rollback", expected: draining }, ready)).toThrow();
});

it("fails closed on interruption before activation and rolls back the stopped trial", () => {
  expect(() => changeLocalMode({ op: "stage", target, expectedEpoch: 0 }, () => { throw Error("fault"); })).toThrow("fault");
  reserveServiceProfile().close();
  const staged = stage();
  expect(() => reserveModeAwareService()).toThrow("incomplete");
  expect(() => changeLocalMode({ op: "activate", expected: staged }, () => false)).toThrow();
  expect(() => reserveModeAwareService()).toThrow("incomplete");
  expect(() => reserveServiceProfile()).toThrow();
  changeLocalMode({ op: "rollback", expected: staged }, ready);
  const restarted = reserveModeAwareService();
  expect(restarted.mode).toBeNull();
  restarted.db.close();
});

it.each(["reserved", "activated"])("rejects incoming %s before a mounted graph exists", state => {
  const path = join(base, "writer/decisions.db");
  sql(path, "CREATE TABLE incoming(state TEXT); INSERT INTO incoming VALUES('" + state + "')");
  chmodSync(path, 0o600);
  expect(() => stage()).toThrow(/incoming/);
  sql(path, "UPDATE incoming SET state='rejected'");
  expect(stage().phase).toBe("staged");
});

it.each(["graph","seat","outgoing","mount","override"])("does not install local authority over %s", state => {
  if (state === "graph") sql(writer, "CREATE TABLE workstream_binding(pair TEXT); INSERT INTO workstream_binding VALUES('a')");
  if (state === "seat") sql(writer, "CREATE TABLE hub_seat_pin(digest TEXT)");
  if (state === "outgoing") sql(writer, "CREATE TABLE outgoing(hold TEXT,challenge TEXT)");
  if (state === "mount") mkdirSync(join(base, "hub/workstreams"), { recursive: true });
  if (state === "override") vi.stubEnv("AM_REGISTRY", registry);
  expect(() => stage()).toThrow();
});

it("refuses startup after a mount appears, including a missing table at an active epoch", () => {
  activate();
  const mount = join(base, "hub/workstreams");
  mkdirSync(mount, { recursive: true });
  expect(() => reserveModeAwareService()).toThrow();
  rmSync(mount, { recursive: true });
  sql(writer, "DROP TABLE local_dispatch_mode");
  expect(() => reserveModeAwareService()).toThrow();
  expect(() => reserveServiceProfile()).toThrow();
});

it("checks the actual rollback session even if the expected pin is unchanged", () => {
  const active = activate();
  const draining = changeLocalMode({ op: "drain", expected: active }, ready)!;
  sql(registry, "UPDATE agents SET agent_session='replacement'");
  expect(() => changeLocalMode({ op: "rollback", expected: draining }, ready)).toThrow(/identity/);
  expect(() => reserveServiceProfile()).toThrow();
});

it("rejects an alternate registry or copied database even if IDs match", () => {
  activate();
  vi.stubEnv("AM_REGISTRY", registry);
  expect(() => reserveModeAwareService()).toThrow();
  vi.stubEnv("AM_REGISTRY", undefined);
  renameSync(registry, registry + ".old");
  copyFileSync(registry + ".old", registry);
  expect(() => reserveModeAwareService()).toThrow(/pin/);
});

it("recovers a lost stage response without starting either writer", () => {
  stage();
  const { mode, epoch } = inspectStoppedMode();
  expect(mode).toMatchObject({ ...target, phase: "staged", generation: epoch });
  expect(() => reserveModeAwareService()).toThrow("incomplete");
  expect(() => lockProfile(false)).toThrow();
  changeLocalMode({ op: "rollback", expected: mode! }, ready);
  expect(inspectStoppedMode()).toEqual({ mode: null, epoch: 2 });
});

it("does not accept an orphan incoming transfer journal or a non-table decision source", () => {
  const path = join(base, "writer/decisions.db");
  sql(path + "-journal", "CREATE TABLE pending(x)");
  expect(() => stage()).toThrow("incoming");
  rmSync(path + "-journal");
  sql(path, "CREATE VIEW incoming AS SELECT 'rejected' AS state");
  chmodSync(path, 0o600);
  expect(() => stage()).toThrow("incoming");
});

it("detects rollback session changes inside the final reconciliation callback", () => {
  const expected = stage();
  expect(() => changeLocalMode({ op: "activate", expected }, () => {
    sql(registry, "UPDATE agents SET pane_id='another-pane'");
    return true;
  })).toThrow("identity");
  sql(registry, "UPDATE agents SET pane_id='p'");
  expect(inspectStoppedMode().mode).toEqual(expected);
});

it.each(["staged", "active"])("recovers a %s trial when the registered coordinator exited", phase => {
  sql(registry, "UPDATE agents SET ended_at=1");
  expect(() => stage()).toThrow(/identity/);
  sql(registry, "UPDATE agents SET ended_at=NULL");
  const expected = phase === "staged" ? stage() : activate();
  sql(registry, "UPDATE agents SET ended_at=2");
  if (phase === "staged") expect(() => changeLocalMode({ op: "activate", expected }, ready)).toThrow(/identity/);
  const pin = phase === "staged" ? expected : changeLocalMode({ op: "drain", expected }, ready)!;
  const rollback = { op: "rollback", expected: pin } as const;
  expect(() => changeLocalMode(rollback, () => false)).toThrow(/reconciliation/);
  sql(registry, "UPDATE agents SET pane_id='replaced'");
  expect(() => changeLocalMode(rollback, ready)).toThrow(/identity/);
  sql(registry, "UPDATE agents SET pane_id='p'");
  expect(changeLocalMode(rollback, ready)).toBeNull();
  expect(inspectStoppedMode()).toEqual({ mode: null, epoch: 2 });
  reserveServiceProfile().close();
});

it.each(["AM_HUB_MODE", "AM_HUB_WORKSTREAMS_SHA256"])("refuses %s before stage and at restart", key => {
  vi.stubEnv(key, "1");
  expect(() => stage()).toThrow();
  vi.stubEnv(key, undefined);
  activate();
  vi.stubEnv(key, "1");
  expect(() => reserveModeAwareService()).toThrow();
});

it("blocks retired incoming decisions", () => {
  const path = join(base, "writer/decisions.db");
  sql(path, "CREATE TABLE retired_incoming(state TEXT)");
  chmodSync(path, 0o600);
  expect(() => stage()).toThrow(/incoming/);
});

it.each(["hold", "backup", "state"])("rejects a concurrent writer %s", column => {
  const expected = stage();
  sql(writer, "UPDATE writer SET " + column + "='occupied'");
  expect(() => changeLocalMode({ op: "activate", expected }, ready)).toThrow(/authority/);
  expect(() => reserveModeAwareService()).toThrow(/authority/);
});

it("does not wrap an exhausted epoch", () => {
  sql(writer, "PRAGMA user_version=2147483646");
  expect(() => stage(2147483646)).toThrow(/epoch/);
  expect(inspectStoppedMode()).toEqual({ mode: null, epoch: 2147483646 });
});
