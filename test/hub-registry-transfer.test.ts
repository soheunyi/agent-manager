import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, readFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HubStore } from "../server/hubStore.ts";
import { directoryPin } from "../server/machineDirectory.ts";
import { pairGenerations, prepareGeneration } from "../server/offlineMachineRegistry.ts";
import { Registry } from "../server/registry.ts";
import { backupRegistry, logicalStateDigest } from "../server/registryBackup.ts";
import { sourceHold, transferSource } from "../server/registryCutover.ts";
import { exportDirectory, hubDecision } from "../server/registryTransfer.ts";
import { lockProfile, reserveServiceProfile } from "../server/registryWriter.ts";

const temp: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of temp.splice(0)) rmSync(root, { recursive: true, force: true });
});

const config = (home: string) => join(home, ".config", "agent-manager");
const use = (home: string) => vi.stubEnv("HOME", home);
const chat = {
  provider: "codex-app",
  session: "same",
  pane: "codex-app:same",
  revision: "1",
  status: "recent",
} as const;
function hub(home: string) {
  mkdirSync(home, { mode: 0o700 });
  use(home);
  reserveServiceProfile().close();
  const dir = join(config(home), "hub");
  mkdirSync(dir, { mode: 0o700 });
  const file = join(dir, "devices.db");
  const store = new HubStore(file);
  try {
    const laptop = store.enroll("laptop"),
      remote = store.enroll("hub");
    chmodSync(file, 0o600);
    return { home, file, laptop, remote };
  } finally {
    store.close();
  }
}

async function setup() {
  const root = mkdtempSync(join(tmpdir(), "registry-transfer-"));
  temp.push(root);
  const path = (leaf: string) => join(root, leaf);
  const home = path("source");
  mkdirSync(home, { mode: 0o700 });
  vi.stubEnv("AM_REGISTRY", undefined);
  use(home);
  reserveServiceProfile().close();
  const file = join(config(home), "registry.db");
  const reg = new Registry(file, { cacheFile: ":memory:" });
  try {
    const db = reg.getDatabase();
    db.exec(`INSERT INTO agents(id,source,kind,product,agent_session,pane_id,external_id,created_at,last_seen_at) VALUES
      ('coord','herdr','codex','codex','coord','w1:p1',NULL,1,2),
      ('thread','codex-app','codex','codex-app',NULL,NULL,'same',1,2);
      UPDATE agents SET cwd='/private-folder';
      INSERT INTO messages(from_agent_id,to_agent_id,text,sent_at,via,outcome) VALUES ('coord','thread','preserve',3,'am','queued')`);
    reg.setCoordinator(reg.createWorkstream("original", "thread", 3).id, "coord");
    db.prepare("VACUUM INTO ?").run(path("offline.db"));
    db.exec("PRAGMA journal_mode=DELETE");
  } finally {
    reg.close();
  }
  chmodSync(path("offline.db"), 0o600);
  const backup = await backupRegistry(path("offline.db"), path("backup"));
  const primary = prepareGeneration(backup.backupDir, backup.sha256, "laptop", path("first"));
  const empty = new Registry(path("secondary.db"), { cacheFile: ":memory:" });
  empty.getDatabase().exec("PRAGMA journal_mode=DELETE");
  empty.close();
  const other = await backupRegistry(path("secondary.db"), path("secondary"));
  const secondary = prepareGeneration(other.backupDir, other.sha256, "hub", path("second"));
  const full = pairGenerations(primary, secondary, path("pair"));
  const pair = exportDirectory(full, path("directory"));
  const hold = () => sourceHold(home, backup.backupDir, backup.sha256);
  const { id } = hold();
  const a = hub(path("a"));
  use(home);
  const source = (op: "seal" | "release", receipt: unknown) =>
    transferSource(home, backup.backupDir, backup.sha256, id, { op, receipt });
  const offer = () => transferSource(home, backup.backupDir, backup.sha256, id, { op: "offer", pair: full });
  const cancel = () => sourceHold(home, backup.backupDir, backup.sha256, id);
  const reserve = (offer: unknown) => hubDecision(a.home, "reserve", offer, pair);
  const activate = (seal: unknown) => hubDecision(a.home, "activate", seal, pair);
  const reject = (r: unknown) => hubDecision(a.home, "reject", r);
  return {
    home,
    path,
    file,
    a,
    backup,
    primary,
    full,
    pair,
    id,
    offer,
    hold,
    source,
    cancel,
    reserve,
    activate,
    reject,
  };
}

describe.skipIf(!DatabaseSync.prototype.serialize || !DatabaseSync.prototype.deserialize)(
  "paired registry transfer",
  () => {
    it("pins one destination, survives lost replies and keeps fresh polls on replay", async () => {
      const w = await setup();
      const offer = w.offer();
      expect(w.offer()).toEqual(offer);
      const other = hub(w.path("b"));
      const rival = hubDecision(other.home, "reserve", offer, w.pair);
      use(w.a.home);
      const reserved = w.reserve(offer);
      expect(w.reserve(offer)).toEqual(reserved);
      expect(() => w.activate(reserved)).toThrow();
      use(w.home);
      const stale = new DatabaseSync(w.file);
      try {
        const update = stale.prepare("UPDATE messages SET read_at=9");
        const seal = w.source("seal", reserved);
        expect(w.source("seal", reserved)).toEqual(seal);
        expect(() => w.source("seal", rival)).toThrow(/another/);
        expect(w.cancel).toThrow(/Sealed/);
        expect(() => update.run()).toThrow(/suspended/);
        use(other.home);
        expect(() => hubDecision(other.home, "activate", { ...seal, challenge: rival.challenge }, w.pair)).toThrow(
          /seal/,
        );
        const wrong = hubDecision(other.home, "reject", rival);
        use(w.home);
        expect(() => w.source("release", { ...wrong, challenge: reserved.challenge })).toThrow(/rejection/);
        use(w.a.home);
        const active = w.activate(seal);
        expect(active.stage).toBe("activated");
        expect(() => w.reject(reserved)).toThrow(/activated/);
        const store = new HubStore(w.a.file);
        try {
          store.configureDirectory(w.pair);
          store.poll(w.a.laptop, [chat], [], () => false);
          store.poll(w.a.remote, [chat], [], () => false);
          expect(store.currentAgent("laptop", chat.pane)).toBe("thread");
          expect(store.currentAgent("hub", chat.pane)).toBeTruthy();
          expect(store.currentAgent("hub", chat.pane)).not.toBe("thread");
        } finally {
          store.close();
        }
        expect(w.activate(seal)).toEqual(active);
        const db = new DatabaseSync(w.a.file);
        try {
          expect(db.prepare("SELECT count(*) n FROM directory_hub_report_cursors").get()?.n).toBe(2);
          expect(db.prepare("SELECT agent_id FROM directory_coordinators").all()).toEqual([{ agent_id: "coord" }]);
        } finally {
          db.close();
        }
        use(w.home);
        expect(w.cancel).toThrow(/Sealed/);
        expect(() => reserveServiceProfile()).toThrow(/suspended/);
        expect(() => update.run()).toThrow(/suspended/);
      } finally {
        stale.close();
      }
    });

    it("only a durable rejection restores the held source, and delayed activation fails", async () => {
      const w = await setup();
      const offer = w.offer();
      use(w.a.home);
      const r = w.reserve(offer);
      use(w.home);
      const seal = w.source("seal", r);
      expect(() => w.source("release", { ...r, stage: "rejected", nonce: "0".repeat(64) })).toThrow(/rejection/);
      use(w.a.home);
      const rejection = w.reject(r);
      expect(w.reject(r)).toEqual(rejection);
      expect(() => w.activate(seal)).toThrow(/rejected/);
      use(w.home);
      expect(w.source("release", rejection).suspended).toBe(false);
      reserveServiceProfile().close();
      const db = new DatabaseSync(w.file);
      try {
        expect(logicalStateDigest(db)).toBe(w.backup.stateDigest);
      } finally {
        db.close();
      }
      expect(w.hold().id).not.toBe(w.id);
      expect(() => w.source("release", rejection)).toThrow(/stale/);
      use(w.a.home);
      expect(() => w.activate(seal)).toThrow(/rejected/);
    });

    it("does not accept a naked generation, forged seal or a rotated enrollment", async () => {
      const w = await setup();
      const offer = w.offer();
      use(w.a.home);
      const r = w.reserve(offer);
      const denied = new HubStore(w.a.file);
      try {
        expect(() => denied.configureDirectory(w.pair)).toThrow(/activation/);
      } finally {
        denied.close();
      }
      use(w.home);
      expect(() => w.source("seal", { ...r, challenge: "1".repeat(64) })).toThrow(/Damaged/);
      const seal = w.source("seal", r);
      use(w.a.home);
      expect(() => w.activate({ ...seal, signature: "0".repeat(128) })).toThrow(/seal/);
      const service = reserveServiceProfile();
      try {
        expect(() => w.activate(seal)).toThrow(/active/);
      } finally {
        service.close();
      }
      const device = new HubStore(w.a.file);
      try {
        device.revoke("hub");
        device.enroll("hub");
      } finally {
        device.close();
      }
      expect(() => w.activate(seal)).toThrow(/enrollment/);
      const rejection = w.reject(r);
      const db = new DatabaseSync(w.a.file);
      try {
        expect(directoryPin(db)).toBeUndefined();
      } finally {
        db.close();
      }
      use(w.home);
      expect(w.source("release", rejection).suspended).toBe(false);
    });

    it("does not reopen the registry if only one authority was rolled back", async () => {
      const w = await setup();
      const offer = w.offer();
      const sourceAuthority = join(config(w.home), "writer", "authority.db");
      copyFileSync(sourceAuthority, w.path("old-source"));
      use(w.a.home);
      const r = w.reserve(offer);
      const ledger = join(config(w.a.home), "writer", "decisions.db");
      copyFileSync(ledger, w.path("old-hub"));
      use(w.home);
      const seal = w.source("seal", r);
      copyFileSync(w.path("old-source"), sourceAuthority);
      expect(w.cancel).toThrow(/Stale/);
      expect(() => reserveServiceProfile()).toThrow(/suspended/);
      use(w.a.home);
      w.activate(seal);
      copyFileSync(w.path("old-hub"), ledger);
      expect(() => w.reject(r)).toThrow(/Inconsistent/);
    });

    it("fails atomically on a late decision write error and retries with the same ticket", async () => {
      const w = await setup();
      const offer = w.offer();
      use(w.a.home);
      const r = w.reserve(offer);
      use(w.home);
      const seal = w.source("seal", r);
      use(w.a.home);
      const ledger = join(config(w.a.home), "writer", "decisions.db");
      const db = new DatabaseSync(ledger);
      try {
        db.exec("CREATE TRIGGER fail BEFORE UPDATE ON incoming BEGIN SELECT RAISE(ABORT,'injected'); END");
      } finally {
        db.close();
      }
      expect(() => w.activate(seal)).toThrow(/injected/);
      const check = new DatabaseSync(w.a.file);
      try {
        expect(directoryPin(check)).toBeUndefined();
        expect(check.prepare("SELECT state FROM transfer_record").get()?.state).toBe("reserved");
      } finally {
        check.close();
      }
      const retry = new DatabaseSync(ledger);
      try {
        retry.exec("DROP TRIGGER fail");
      } finally {
        retry.close();
      }
      expect(w.activate(seal).stage).toBe("activated");
    });

    it("can cancel before sealing, and rejects unrelated or stale source offers", async () => {
      const w = await setup();
      const offer = w.offer();
      use(w.a.home);
      expect(() => w.reserve({ ...offer, backup: "a".repeat(64) })).toThrow(/held laptop/);
      expect(() => hubDecision(w.a.home, "reserve", offer, w.primary)).toThrow(/generation/);
      const r = w.reserve(offer);
      use(w.home);
      expect(w.cancel().suspended).toBe(false);
      expect(w.hold().id).not.toBe(w.id);
      expect(() => w.source("seal", r)).toThrow(/stale/);
      use(w.a.home);
      expect(w.reject(r).stage).toBe("rejected");
      expect(() => w.activate(r)).toThrow(/rejected/);
    });

    it("survives death on either side of commitment without returning conflicting receipts", async () => {
      const w = await setup();
      const offer = w.offer();
      use(w.a.home);
      const r = w.reserve(offer);
      const crash = (home: string, op: string, input: unknown, timing: string) => {
        const child = spawnSync(
          process.execPath,
          [
            "--input-type=module",
            "-e",
            `
        import {DatabaseSync} from 'node:sqlite';
        const exec=DatabaseSync.prototype.exec;
        DatabaseSync.prototype.exec=function(sql) {
          if(sql==='COMMIT' && this.location()?.endsWith(process.env.TARGET)) {
            if(process.env.TIMING==='after') exec.call(this,sql);
            process.kill(process.pid,'SIGKILL');
          }
          return exec.call(this,sql);
        };
        process.argv.splice(1,0,"scripts/hub-machine-registry.ts");
        await import("./scripts/hub-machine-registry.ts");
      `,
            op,
            home,
            ...(op === "seal-source"
              ? [w.backup.backupDir, "--sha256", w.backup.sha256, w.id]
              : [w.pair.image, "--sha256", w.pair.sha256]),
          ],
          {
            env: {
              HOME: home,
              PATH: home,
              TIMING: timing,
              TARGET: op === "seal-source" ? "authority.db" : "devices.db",
            },
            encoding: "utf8",
            input: JSON.stringify(input),
            timeout: 5000,
          },
        );
        expect(child.signal, child.stderr).toBe("SIGKILL");
        expect(child.stdout).toBe("");
      };
      use(w.home);
      for (const timing of ["before", "after"]) {
        crash(w.home, "seal-source", r, timing);
        const { db, held } = lockProfile(false);
        try {
          expect(held).toMatchObject({ transfer: timing === "before" ? "offered" : "sealed" });
        } finally {
          db.close();
        }
      }
      expect(w.cancel).toThrow(/Sealed/);
      const seal = w.source("seal", r);
      use(w.a.home);
      crash(w.a.home, "activate-hub", seal, "before");
      expect(w.reserve(offer)).toEqual(r);
      crash(w.a.home, "activate-hub", seal, "after");
      expect(() => w.reject(r)).toThrow(/activated/);
      expect(w.activate(seal).stage).toBe("activated");
    });

    it("exports just the pinned identity data and activates on a receiver without SQLite serialization", async () => {
      const w = await setup();
      const run = (home: string, args: string[], input = "") => {
        const child = spawnSync(
          process.execPath,
          [
            "--input-type=module",
            "-e",
            `
        import {DatabaseSync} from "node:sqlite";
        if (process.env.NO_DESERIALIZE==="1") {
          delete DatabaseSync.prototype.deserialize;
          delete DatabaseSync.prototype.serialize;
        }
        process.argv.splice(1,0,"scripts/hub-machine-registry.ts");
        await import("./scripts/hub-machine-registry.ts");
      `,
            ...args,
          ],
          {
            env: { HOME: home, PATH: home, NO_DESERIALIZE: home === w.home ? "0" : "1" },
            encoding: "utf8",
            timeout: 6000,
            input,
          },
        );
        expect(child.status, child.stderr).toBe(0);
        expect(child.stdout).not.toMatch(/preserve|private-folder|signer|nonce/);
        return child.stdout;
      };
      const full = [w.full.image, "--sha256", w.full.sha256];
      const exported = JSON.parse(run(w.home, ["directory-copy", ...full, w.path("again")]));
      expect(exported.sha256).toBe(w.pair.sha256);
      const text = readFileSync(exported.image, "utf8");
      expect(text).not.toMatch(/preserve|original|private-folder|phone_credentials|grants|messages/);
      expect(text).toContain("thread");
      const source = [w.home, w.backup.backupDir, "--sha256", w.backup.sha256, w.id];
      const target = [w.a.home, exported.image, "--sha256", exported.sha256];
      const offer = run(w.home, ["offer-source", ...source, ...full]);
      const reserved = run(w.a.home, ["reserve-hub", ...target], offer);
      const seal = run(w.home, ["seal-source", ...source], reserved);
      const activated = run(w.a.home, ["activate-hub", ...target], seal);
      expect(JSON.parse(activated).stage).toBe("activated");
      expect(run(w.a.home, ["activate-hub", ...target], seal)).toBe(activated);
      expect(JSON.parse(run(w.home, ["source-status"])).held.transfer).toBe("sealed");
    }, 15000);
  },
);
