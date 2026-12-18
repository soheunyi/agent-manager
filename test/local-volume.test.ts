import { afterEach, expect, it, vi } from "vitest";
import { chmodSync, copyFileSync, lstatSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { localFileIdentity, volumeIdentity } from "../server/localFileIdentity.ts";
import { pinLocalDataVolume, inspectStoppedMode, reserveModeAwareService, reserveServiceProfile } from "../server/registryWriter.ts";
import { trialStore, trialStoreIdentity } from "../server/localTrial.ts";
import { trialOperator } from "../server/trialOperator.ts";
import { Registry } from "../server/registry.ts";
import { localIdeaProfile } from "../server/localIdeaProfile.ts";
import { view } from "./helpers.ts";

const uuid = "12345678-1234-1234-1234-123456789abc";
it("survives device renumbering only for the same data volume and inode", () => {
  const old = { dev: 12n, ino: 345n };
  const next = { dev: 19n, ino: 345n };
  const pin = volumeIdentity(old, {dev: old.dev, uuid});
  expect(volumeIdentity(next, {dev: next.dev, uuid})).toBe(pin);
  expect(volumeIdentity(next, {dev: next.dev, uuid: uuid.replace("1","2")})).not.toBe(pin);
  expect(volumeIdentity({...next, ino: 346n}, {dev: next.dev, uuid})).not.toBe(pin);
  expect(() => volumeIdentity(next, {dev: old.dev, uuid})).toThrow();
  expect(localFileIdentity(next, localFileIdentity(old))).not.toBe(localFileIdentity(old));
});

let home: string | undefined;
afterEach(() => {
  vi.unstubAllEnvs();
  if (home) rmSync(home,{recursive:true,force:true});
  home=undefined;
});

it.skipIf(process.platform !== "darwin" || !process.env.AM_TEST_APFS)(
  "pins a stopped profile, reopens it and refuses replacement of either file", async () => {
    home = mkdtempSync(join(tmpdir(),"am-volume-"));
    vi.stubEnv("HOME", home);
    for (const key of ["AM_REGISTRY","AM_HUB_MODE","AM_HUB_WORKSTREAMS_SHA256"]) vi.stubEnv(key,undefined);
    reserveServiceProfile().close();
    const path = join(home, ".config/agent-manager/registry.db");
    let reg = new Registry(path);
    const main = view({key:"codex-app:main",source:"codex-app",kind:"codex"});
    const ids = reg.reconcile([main],1,true);
    const workstream = reg.createWorkstream("Test",ids.get(main.key)!.id).id;
    reg.close();
    chmodSync(path,0o600);
    const op = trialOperator(()=>true);
    const before = op.activate(op.stage({workstream},0),[]);
    const file = trialStore(before.instance);
    expect(before.registry).not.toMatch(/^apfs:/);
    const originalStore = trialStoreIdentity(file);
    const setStore = (key: string) => {
      const db = new DatabaseSync(path);
      try { db.prepare("UPDATE local_trial SET store=? WHERE instance=?").run(key,before.instance); }
      finally { db.close(); }
    };
    setStore("0:1");
    await expect(pinLocalDataVolume()).rejects.toThrow("Mismatched local profile");
    expect(inspectStoppedMode().mode?.registry).toBe(before.registry);
    setStore(originalStore);
    const busy = reserveModeAwareService();
    try { await expect(pinLocalDataVolume()).rejects.toThrow(); } finally { busy.db.close(); }
    expect(await pinLocalDataVolume()).toMatchObject({changed:true});
    // Simulate an interruption after the receipt commit and before authority commit.
    const authority = new DatabaseSync(join(home,".config/agent-manager/writer/authority.db"));
    authority.prepare("UPDATE local_dispatch_mode SET registry=?").run(before.registry);
    authority.close();
    expect(await pinLocalDataVolume()).toMatchObject({changed:true});
    expect(await pinLocalDataVolume()).toEqual({changed:false});
    const after = inspectStoppedMode().mode!;
    expect(after.registry).toBe(volumeIdentity(lstatSync(path,{bigint:true})));
    expect(after.generation).toBe(before.generation);
    const lock = reserveModeAwareService();
    reg = new Registry(path);
    try { expect(localIdeaProfile(lock,reg).enabledLocal(workstream)).toBe(true); }
    finally {reg.close();lock.db.close();}
    const db = new DatabaseSync(path,{readOnly:true});
    const saved = db.prepare("SELECT store FROM local_trial").get()!.store;
    db.close();
    expect(saved).toBe(volumeIdentity(lstatSync(file,{bigint:true})));
    renameSync(file,file+".old");
    copyFileSync(file+".old",file);
    expect(trialStoreIdentity(file,saved)).not.toBe(saved);
    await expect(pinLocalDataVolume()).rejects.toThrow();
    renameSync(path,path+".old");
    copyFileSync(path+".old",path);
    expect(()=>inspectStoppedMode()).toThrow();
  });
