import { mkdtempSync, mkdirSync, rmSync, copyFileSync, renameSync, linkSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, it, expect, vi } from "vitest";
import { Registry } from "../server/registry.ts";
import { changeLocalMode, reserveModeAwareService, reserveServiceProfile } from "../server/registryWriter.ts";
import { localIdeaProfile, primaryIdeaThread } from "../server/localIdeaProfile.ts";
import { ideaOwners, initializeIdeaPins, pinIdeaOwner } from "../server/ideaOwnership.ts";
import { herdrView, view } from "./helpers.ts";

let home: string, file: string;
let source: DatabaseSync;
let registry: Registry;
const close: DatabaseSync[] = [];
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "local-"));
  vi.stubEnv("HOME", home);
  for (const name of ["CODEX_HOME","AM_REGISTRY","AM_HUB_MODE","AM_HUB_WORKSTREAMS_SHA256"]) vi.stubEnv(name, undefined);
  mkdirSync(join(home,".codex"));
  source = new DatabaseSync(join(home,".codex/state_5.sqlite"));
  source.exec(`CREATE TABLE threads(id TEXT, originator TEXT, archived INTEGER, thread_source TEXT);
    CREATE TABLE thread_spawn_edges(child_thread_id TEXT);
    INSERT INTO threads VALUES('one','Codex Desktop',0,'user');`);
  reserveServiceProfile().close();
  file = join(home, ".config/agent-manager/registry.db");
  registry = new Registry(file);
});
afterEach(() => {
  for (const db of close.splice(0)) if (db.isOpen) db.close();
  registry.close();
  source.close();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

function active() {
  const pane = herdrView("p","claude","original");
  const chat = (id: string) => view({ key: "codex-app:" + id, source: "codex-app", kind: "codex" });
  const ids = registry.reconcile([pane,chat("main"),chat("one")], 1, true);
  const main = ids.get("codex-app:main")!.id, agent = ids.get("codex-app:one")!.id;
  const workstream = registry.createWorkstream("Work",main).id;
  const coordinator = ids.get(pane.key)!.id;
  registry.setCoordinator(workstream,coordinator);
  const idea = registry.addIdea(workstream,"Idea","","user",false).id;
  registry.setAgentIdea(agent,idea,"user");
  const target = { workstream, coordinator, session: "original", pane: "p" };
  const expected = changeLocalMode({ op: "stage", expectedEpoch: 0, target }, () => true)!;
  changeLocalMode({ op: "activate", expected }, () => true);
  const reservation = reserveModeAwareService();
  close.push(reservation.db);
  const db = registry.getDatabase();
  initializeIdeaPins(db);
  const profile = localIdeaProfile(reservation,registry);
  const owner = { workstream, agent, idea, threadId: "one" };
  pinIdeaOwner(db, profile, owner);
  return { owner, reservation, profile, owners: ideaOwners(db,profile) };
}

it("admits only active and draining modes and keeps existing owners during drain", () => {
  const h = active();
  const expected = h.reservation.mode!;
  expect(() => localIdeaProfile({ db: h.reservation.db, mode: { ...expected, phase: "staged" } },registry))
    .toThrow("Local Idea profile unavailable");
  h.reservation.db.close();
  changeLocalMode({ op: "drain", expected }, () => true);
  const draining = reserveModeAwareService();
  close.push(draining.db);
  expect(draining.mode?.phase).toBe("draining");
  const policy = localIdeaProfile(draining, registry);
  expect(ideaOwners(registry.getDatabase(),policy).byThread("one")).toMatchObject(h.owner);
});

it.each(["ROLLBACK","COMMIT","replace","hub","digest","unseat","pane"])(
  "revokes the existing owner on %s", fault => {
    const h = active();
    const db = registry.getDatabase();
    if (fault === "ROLLBACK" || fault === "COMMIT") h.reservation.db.exec(fault);
    if (fault === "replace") {
      const lock = join(home,".config/agent-manager/writer/authority.db");
      renameSync(lock, lock + ".prior");
      copyFileSync(lock + ".prior",lock);
    }
    if (fault === "hub") vi.stubEnv("AM_HUB_MODE","1");
    if (fault === "digest") vi.stubEnv("AM_HUB_WORKSTREAMS_SHA256","abc");
    if (fault === "unseat") db.exec("UPDATE workstreams SET coordinator_id=NULL");
    if (fault === "pane") db.exec("UPDATE agents SET pane_id='other' WHERE source='herdr'");
    expect(h.profile.enabledLocal(h.owner.workstream)).toBe(false);
    expect(h.owners.byThread("one")).toBeNull();
  });

it.each(["ended_at=123","external_id='different'"])("rejects desktop agent with %s", field => {
  const h = active();
  source.exec("UPDATE threads SET originator='codex_work_desktop'");
  expect(h.profile.primary("one",h.owner.agent)).toBe(true);
  expect(primaryIdeaThread("")).toBe(false);
  expect(primaryIdeaThread("one\0")).toBe(false);
  registry.getDatabase().prepare("UPDATE agents SET " + field + " WHERE id=?").run(h.owner.agent);
  expect(h.profile.primary("one",h.owner.agent)).toBe(false);
});

it.each(["home","state","hardlink"])("rejects linked desktop storage %s", kind => {
  const path = join(home,kind === "home" ? ".codex" : ".codex/state_5.sqlite");
  if (kind === "hardlink") linkSync(path,path+".alias");
  else {
    renameSync(path,path+".prior");
    symlinkSync(path+".prior",path);
  }
  expect(primaryIdeaThread("one")).toBe(false);
});

it("requires the original held profile even for an existing pin", () => {
  const h = active();
  expect(h.owners.byThread("one")).toMatchObject(h.owner);
  expect(h.profile.enabledLocal("unrelated")).toBe(false);
  expect(h.profile.primary("one","another")).toBe(false);
  h.reservation.db.close();
  expect(h.owners.byThread("one")).toBeNull();
});

it("refuses a legacy writer or a different registry", () => {
  const legacy = reserveModeAwareService();
  expect(() => localIdeaProfile(legacy, registry)).toThrow();
  legacy.db.close();
  const h = active();
  const other = new Registry(join(home, "other.db"));
  try { expect(() => localIdeaProfile(h.reservation,other)).toThrow(); }
  finally { other.close(); }
});

it.each(["archived=1","originator='cli'","thread_source='guardian_review'","thread_source='agent_created_thread'"])(
  "revokes eligibility on %s", field => {
    const h = active();
    source.exec("UPDATE threads SET " + field);
    expect(h.owners.byThread("one")).toBeNull();
  });

it("never accepts child or ambiguous records or an alternate Codex home", () => {
  expect(primaryIdeaThread("one")).toBe(true);
  vi.stubEnv("CODEX_HOME",join(home,".codex-second"));
  expect(primaryIdeaThread("one")).toBe(false);
  vi.stubEnv("CODEX_HOME",undefined);
  source.exec("INSERT INTO thread_spawn_edges VALUES('one')");
  expect(primaryIdeaThread("one")).toBe(false);
  source.exec("DELETE FROM thread_spawn_edges; INSERT INTO threads SELECT * FROM threads");
  expect(primaryIdeaThread("one")).toBe(false);
  source.exec("DROP TABLE threads");
  expect(primaryIdeaThread("one")).toBe(false);
});

it.each(["mount","replacement","moved","override"])("revokes trial authority on %s", fault => {
  const h = active();
  if (fault === "mount") mkdirSync(join(home,".config/agent-manager/hub/workstreams"), { recursive:true });
  if (fault === "replacement") registry.getDatabase().exec("UPDATE agents SET agent_session='other' WHERE source='herdr'");
  if (fault === "override") vi.stubEnv("AM_REGISTRY",file);
  if (fault === "moved") { renameSync(file,file+".prior"); copyFileSync(file+".prior",file); }
  expect(h.profile.enabledLocal(h.owner.workstream)).toBe(false);
});
