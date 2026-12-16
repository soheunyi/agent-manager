import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Registry } from "../server/registry.ts";
import { changeLocalMode, inspectStoppedMode, reserveModeAwareService, reserveServiceProfile,
  type LocalMode, type ModeTarget } from "../server/registryWriter.ts";
import { trialReview } from "../server/trialReview.ts";
import { herdrView } from "./helpers.ts";

let home: string, ledger: string, target: ModeTarget;
const yes = () => true;
const stage = () => changeLocalMode({ op: "stage", expectedEpoch: inspectStoppedMode().epoch, target }, yes)!;
const activate = (expected: LocalMode) => changeLocalMode({ op: "activate", expected },
  mode => !!trialReview(mode, "activate"))!;
const drain = (expected: LocalMode) => changeLocalMode({ op: "drain", expected }, yes)!;
const rollback = (expected: LocalMode) => changeLocalMode({ op: "rollback", expected }, mode => {
  trialReview(mode, "rollback"); return true;
});
function run(sql: string) {
  const db = new DatabaseSync(ledger);
  try { db.exec(sql); } finally { db.close(); }
}
function writer() {
  const db = new DatabaseSync(ledger, { readOnly: true });
  try { return db.prepare("SELECT * FROM review_writer").get(); } finally { db.close(); }
}
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "trial-review-"));
  vi.stubEnv("HOME", home);
  for (const key of ["AM_HUB_MODE","AM_REGISTRY","AM_HUB_WORKSTREAMS_SHA256"]) vi.stubEnv(key, undefined);
  const base = join(home, ".config/agent-manager");
  ledger = join(base, "reviews/pr-review.db");
  reserveServiceProfile().close();
  const registry = new Registry(join(base, "registry.db"));
  const ws = registry.createWorkstream("Agent Manager");
  const worker = herdrView("p", "claude", "session");
  const coordinator = registry.reconcile([worker], 10, true).get(worker.key)!.id;
  registry.setCoordinator(ws.id, coordinator);
  registry.close();
  target = { workstream: ws.id, coordinator, session: "session", pane: "p" };
  execFileSync("python3", ["-I","-B","-c",
    "import sys; sys.path.insert(0,sys.argv[1]); import pr_review as r\nwith r.ledger(): pass",
    resolve("plugin/skills/agent-manager")], { env: { HOME: home, PATH: process.env.PATH } });
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

it("transfers a single writer, preserves pending work and advances across repeated trials", () => {
  run("INSERT INTO heads(pr,sha,base,author,state) VALUES(3,'x','y','human','pending');" +
    "INSERT INTO round_holds VALUES(3,'x','fixture',NULL)");
  const first = activate(stage());
  expect(writer()).toMatchObject({ mode: "server", generation: 1 });
  const service = reserveModeAwareService();
  try {
    expect(trialReview(service.mode!, "verify")).toEqual({ instance: first.instance, generation: 1, workstream: target.workstream });
    expect(() => trialReview(first, "rollback")).toThrow();
  } finally { service.db.close(); }
  rollback(drain(first));
  expect(writer()).toMatchObject({ mode: "coordinator", generation: 2 });
  const second = activate(stage());
  expect(second.instance).not.toBe(first.instance);
  expect(() => trialReview(first, "verify")).toThrow();
  expect(trialReview(second, "verify")?.generation).toBe(3);
  rollback(drain(second));
  expect(writer()).toMatchObject({ mode: "coordinator", generation: 4 });
  const db = new DatabaseSync(ledger, { readOnly: true });
  try {
    expect(db.prepare("SELECT state FROM heads").get()?.state).toBe("pending");
    expect(db.prepare("SELECT decision FROM round_holds").get()?.decision).toBeNull();
  } finally { db.close(); }
});

it("recovers interrupted activation and rollback without transferring twice", () => {
  const expected = stage();
  expect(() => changeLocalMode({ op: "activate", expected }, mode => {
    trialReview(mode, "activate"); throw Error("lost activation receipt");
  })).toThrow("lost activation");
  expect(writer()?.generation).toBe(1);
  expect(() => reserveServiceProfile()).toThrow();
  expect(() => reserveModeAwareService()).toThrow();
  const active = activate(expected);
  expect(writer()?.generation).toBe(1);
  const draining = drain(active);
  expect(() => changeLocalMode({ op: "rollback", expected: draining }, mode => {
    trialReview(mode, "rollback"); throw Error("lost rollback receipt");
  })).toThrow("lost rollback");
  expect(writer()?.generation).toBe(2);
  expect(() => trialReview(draining, "verify")).toThrow();
  rollback(draining);
  expect(writer()?.generation).toBe(2);
  reserveServiceProfile().close();
});

it.each(["reserved","running","posting","delivery"])("blocks unsettled %s at the handover boundary", state => {
  const pin = stage();
  run(state === "delivery" ? "INSERT INTO deliveries VALUES('key','agent','sending')" :
    "INSERT INTO heads(pr,sha,base,author,state) VALUES(1,'x','y','human','" + state + "')");
  expect(() => activate(pin)).toThrow();
  expect(inspectStoppedMode().mode).toEqual(pin);
  // An untransferred stage can safely abort without disturbing the
  // original writer or pretending that the unsettled claim was resolved.
  expect(rollback(pin)).toBeNull();
});

it("keeps the server writer until an in-flight dispatch has been reconciled", () => {
  const pin = drain(activate(stage()));
  run("INSERT INTO heads(pr,sha,base,author,state) VALUES(1,'x','y','human','running')");
  expect(() => rollback(pin)).toThrow();
  expect(trialReview(pin, "verify")?.generation).toBe(1);
  run("UPDATE heads SET state='ready'");
  expect(rollback(pin)).toBeNull();
  expect(writer()).toMatchObject({ mode: "coordinator", generation: 2 });
});

it("refuses a missing ledger or stale workstream without creating a new writer", () => {
  const pin = stage();
  expect(() => trialReview({ ...pin, workstream: crypto.randomUUID() }, "activate")).toThrow();
  renameSync(ledger, ledger + ".saved");
  expect(() => activate(pin)).toThrow();
  expect(() => writer()).toThrow();
});
