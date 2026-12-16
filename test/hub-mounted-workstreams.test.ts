import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it, expect, vi } from "vitest";
import { hubEnvironment } from "../scripts/hub.ts";
import { relayOwnerCommand } from "../scripts/hub-relay-owner.ts";
import { createHubControl } from "../server/hubControl.ts";
import { checkpointHub, recoverHub, verifyHubCheckpoint } from "../server/hubRecovery.ts";
import { HubPeerRelay } from "../server/hubPeerRelay.ts";
import { HubStore } from "../server/hubStore.ts";
import { graphPath, installWorkstreams, openWorkstreams } from "../server/hubWorkstreams.ts";
import { pairGenerations, prepareGeneration } from "../server/offlineMachineRegistry.ts";
import { loadPhoneProjectionConfig } from "../server/phoneServer.ts";
import { Registry } from "../server/registry.ts";
import { backupRegistry } from "../server/registryBackup.ts";
import { sourceHold, transferSource } from "../server/registryCutover.ts";
import { exportDirectory, hubDecision } from "../server/registryTransfer.ts";
import { reserveServiceProfile } from "../server/registryWriter.ts";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn();
  vi.unstubAllEnvs();
});
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const config = (home: string) => join(home, ".config", "agent-manager");
const use = (home: string) => vi.stubEnv("HOME", home);

async function fixture(withRelay = true) {
  const root = mkdtempSync(join(tmpdir(), "am-mounted-"));
  const path = (s: string) => join(root, s);
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  for (const key of ["AM_REGISTRY", "AM_HUB_WORKSTREAMS_SHA256", "AM_HUB_DIRECTORY_SHA256", "AM_HUB_LOCAL_ENROLLMENT"])
    vi.stubEnv(key, undefined);
  const source = path("source"),
    home = path("hub");
  for (const h of [source, home]) {
    mkdirSync(h, { mode: 0o700 });
    use(h);
    reserveServiceProfile().close();
  }
  use(source);
  const reg = new Registry(join(config(source), "registry.db"), { cacheFile: ":memory:" });
  const db = reg.getDatabase();
  db.exec(`INSERT INTO agents(id,source,kind,product,external_id,created_at,last_seen_at) VALUES
   ('root','codex-app','codex','codex-app','main',1,1)`);
  const ws = reg.createWorkstream("synthetic", "root", 1);
  const idea = reg.addIdea(ws.id, "receiver", "", "user", false);
  reg.addFinding(idea.id, "first finding", "root");
  db.prepare("VACUUM INTO ?").run(path("acquired.db"));
  db.exec("PRAGMA journal_mode=DELETE");
  reg.close();
  chmodSync(path("acquired.db"), 0o600);
  const saved = await backupRegistry(path("acquired.db"), path("saved"));
  const primary = prepareGeneration(saved.backupDir, saved.sha256, "laptop", path("primary"));
  const empty = new Registry(path("empty.db"), { cacheFile: ":memory:" });
  empty.getDatabase().exec("PRAGMA journal_mode=DELETE");
  empty.close();
  const other = await backupRegistry(path("empty.db"), path("other"));
  const pair = pairGenerations(
    primary,
    prepareGeneration(other.backupDir, other.sha256, "hub", path("secondary")),
    path("pair"),
  );
  const index = exportDirectory(pair, path("index"));
  const { id } = sourceHold(source, saved.backupDir, saved.sha256);
  const offer = transferSource(source, saved.backupDir, saved.sha256, id, { op: "offer", pair });
  use(home);
  const dir = join(config(home), "hub");
  mkdirSync(dir, { mode: 0o700 });
  const devices = join(dir, "devices.db"),
    owners = join(dir, "relay-owners.db"),
    graph = graphPath(dir);
  const original = join(config(home), "registry.db");
  const openLocal = () => new Registry(original, { cacheFile: ":memory:" });
  const openStore = () => new HubStore(devices, { relayFile: owners });
  const local = openLocal(),
    store = openStore();
  for (const file of [devices, owners, original]) chmodSync(file, 0o600);
  const phone = local.phoneCredentials.issue({ label: "fixture" });
  store.enroll("laptop");
  const token = store.enroll("hub");
  store.grant(phone.credential.id, "laptop");
  if (withRelay) new HubPeerRelay(local.getDatabase(), owners, devices);
  store.close();
  local.close();
  const reservation = hubDecision(home, "reserve", offer, index);
  use(source);
  const seal = transferSource(source, saved.backupDir, saved.sha256, id, { op: "seal", receipt: reservation });
  use(home);
  const activate = () => hubDecision(home, "activate", seal, index);
  const install = () => installWorkstreams(home, index, pair);
  const pane = "codex-app:receiver";
  const ledger = new DatabaseSync(owners),
    tree = randomUUID();
  relayOwnerCommand(ledger, ["register", tree, idea.id, "hub"]);
  relayOwnerCommand(ledger, ["bind", tree, "0", "hub", pane]);
  ledger.close();
  const env = () => {
    for (const [k, v] of Object.entries({
      AM_HUB_MODE: "1",
      AM_HUB_CONTROL: "1",
      AM_HUB_DIRECTORY_SHA256: index.sha256,
      AM_HUB_DIRECTORY_IMAGE: index.image,
      AM_HUB_WORKSTREAMS_SHA256: pair.sha256,
    }))
      vi.stubEnv(k, v);
  };
  const open = () => {
    env();
    const guard = reserveServiceProfile(),
      local = openLocal(),
      store = openStore();
    try {
      store.configureDirectory(index);
      const mounted = openWorkstreams(guard, local.getDatabase(), store)!;
      const post = () =>
        mounted.mailbox.recordPassiveExchange({
          workstreamId: ws.id,
          relationship: "child",
          linkId: null,
          linkRevision: null,
          fromIdeaId: ws.id,
          toIdeaId: idea.id,
          fromAgentId: "root",
          toAgentId: mounted.relay.target(idea.id)!.id,
          fromIdeaName: "sender",
          toIdeaName: "receiver",
          text: "after transfer",
          noReply: true,
          deliveryMode: "inbox_queued",
          createdAt: 2,
          idempotencyKey: "repeat",
        }).exchange.id;
      return {
        store,
        local,
        post,
        close() {
          mounted.close();
          store.close();
          local.close();
          guard.close();
        },
      };
    } catch (e) {
      local.close();
      store.close();
      guard.close();
      throw e;
    }
  };
  return {
    source,
    saved,
    home,
    graph,
    devices,
    owners,
    pane,
    phone,
    token,
    pair,
    index,
    original,
    openLocal,
    path,
    activate,
    install,
    open,
    env,
  };
}

describe.skipIf(!DatabaseSync.prototype.serialize || !DatabaseSync.prototype.deserialize)(
  "paired workstream profile",
  () => {
    it("installs and recovers a standalone profile without a local delivery table", async () => {
      const w = await fixture(false);
      w.activate();
      w.install();
      const session = w.open();
      try {
        expect(
          session.local.getDatabase().prepare("SELECT 1 FROM sqlite_schema WHERE name='relay_peer_delivery'").get(),
        ).toBeUndefined();
        session.post();
      } finally {
        session.close();
      }
      const receipt = await checkpointHub(w.home, w.path("fresh"));
      const recovered = recoverHub(receipt.directory, receipt.sha256, w.path("copy"));
      expect(recovered.files).toHaveLength(4);
      const mounted = new DatabaseSync(join(recovered.directory, "workstreams.db"), { readOnly: true });
      try {
        expect(mounted.prepare("SELECT count(*) n FROM relay_peer_delivery").get()?.n).toBe(1);
      } finally {
        mounted.close();
      }
    });

    it("refuses suspending a mounted destination as a source", async () => {
      const w = await fixture();
      w.activate();
      const binding = w.install();
      const args = [w.home, w.saved.backupDir, w.saved.sha256] as const;
      expect(() => sourceHold(...args)).toThrow(/paired hub/);
      expect(() => transferSource(...args, binding.transfer, { op: "offer", pair: w.pair })).toThrow(/paired hub/);
      expect(w.install()).toEqual(binding);
    });

    it("refuses an unbound workstream folder and a fourth file added to a v1 checkpoint", async () => {
      const w = await fixture();
      const receipt = await checkpointHub(w.home, w.path("prior"));
      expect(receipt.files).toHaveLength(3);
      copyFileSync(w.original, join(receipt.directory, "workstreams.db"));
      expect(() => recoverHub(receipt.directory, receipt.sha256, w.path("invalid"))).toThrow();
      expect(existsSync(w.path("invalid"))).toBe(false);
      mkdirSync(join(config(w.home), "hub", "workstreams"), { mode: 0o700 });
      await expect(checkpointHub(w.home, w.path("blocked"))).rejects.toThrow(/Unbound/);
      expect(existsSync(w.path("blocked"))).toBe(false);
    });

    it.each(["devices", "decisions", "graph", "startup"])("recovers spilled rollback pages for %s", async (which) => {
      const w = await fixture();
      w.activate();
      const binding = w.install();
      const file =
        which === "devices" ? w.devices : which === "graph" ? w.graph : join(config(w.home), "writer", "decisions.db");
      const child = spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `
        import { DatabaseSync } from "node:sqlite";
        const db = new DatabaseSync(process.argv[1]);
        db.exec("PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA cache_size=2; PRAGMA cache_spill=ON; BEGIN IMMEDIATE; PRAGMA user_version=12345; CREATE TABLE lost_change AS SELECT randomblob(2097152) AS body");
        process.kill(process.pid,"SIGKILL");
      `,
          file,
        ],
        { env: { HOME: w.home, PATH: w.home }, encoding: "utf8", timeout: 5000 },
      );
      expect(child.signal, child.stderr).toBe("SIGKILL");
      expect(readFileSync(file + "-journal").length).toBeGreaterThan(512);
      const before = new DatabaseSync(file, { readOnly: true });
      try {
        expect(() => before.prepare("SELECT count(*) FROM sqlite_schema").get()).toThrow(/readonly/i);
      } finally {
        before.close();
      }
      if (which === "startup") {
        const s = w.open();
        s.close();
      } else expect(w.install()).toEqual(binding);
      const after = new DatabaseSync(file, { readOnly: true });
      try {
        expect(after.prepare("SELECT 1 FROM sqlite_schema WHERE name='lost_change'").get()).toBeUndefined();
        expect(after.prepare("PRAGMA user_version").get()?.user_version).not.toBe(12345);
      } finally {
        after.close();
      }
    });

    it("uses the activated graph for authenticated device mail and recovers all four stores without duplicate pickup", async () => {
      const w = await fixture();
      w.activate();
      const binding = w.install();
      expect(() => reserveServiceProfile()).toThrow(/original configuration/);
      const first = w.open();
      const caller = first.local.phoneCredentials;
      const user = "test@example.invalid",
        host = "sample.test.ts.net";
      const server = createHubControl(
        loadPhoneProjectionConfig(
          hubEnvironment({ BackendState: "Running", Self: { DNSName: host, Online: true } }, user, true),
        ),
        caller,
        first.store,
      );
      let id: string;
      try {
        expect(() => first.local.createWorkstream("second", null, 4)).toThrow();
        await expect(checkpointHub(w.home, w.path("busy"))).rejects.toThrow(/active/);
        expect(w.install).toThrow(/active/);
        id = first.post();
        server.listen(0, "127.0.0.1");
        await once(server, "listening");
        const addr = server.address();
        if (!addr || typeof addr === "string") throw new Error("Missing test port");
        const poll = (token: string) =>
          new Promise<{ code?: number; body: string }>((resolve, reject) => {
            const req = request(
              {
                host: "127.0.0.1",
                port: addr.port,
                path: "/device/peer-mail",
                method: "POST",
                headers: {
                  host: host + ":8443",
                  "tailscale-user-login": user,
                  "content-type": "application/json",
                  authorization: "Bearer " + token,
                },
              },
              (res) => {
                let body = "";
                res.on("data", (part) => (body += part));
                res.once("end", () => resolve({ code: res.statusCode, body }));
              },
            );
            req.once("error", reject);
            req.end(JSON.stringify({ machine: "hub", panes: [w.pane], receipts: [] }));
          });
        expect((await poll(w.phone.token)).code).toBe(401);
        const offer = await poll(w.token);
        expect(offer.code).toBe(200);
        expect(JSON.parse(offer.body).messages).toMatchObject([{ id, text: "after transfer" }]);
        expect(first.store.peerRelay!.pickups!("hub", w.token, [id])).toEqual([id]);
        expect(first.local.getDatabase().prepare("SELECT 1 FROM messages").get()).toBeUndefined();
      } finally {
        if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
        first.close();
      }
      expect(w.install()).toEqual(binding);
      const next = w.open();
      try {
        expect(next.post()).toBe(id);
        expect(next.store.peerRelay!.poll("hub", w.token, [w.pane], []).messages).toEqual([]);
      } finally {
        next.close();
      }
      const saved = await checkpointHub(w.home, w.path("checkpoint"));
      expect(saved.files).toHaveLength(4);
      const recovered = recoverHub(saved.directory, saved.sha256, w.path("detached"));
      const graph = new DatabaseSync(join(recovered.directory, "workstreams.db"));
      const local = new Registry(join(recovered.directory, "registry.db"), { cacheFile: ":memory:" });
      const owners = join(recovered.directory, "relay-owners.db"),
        devices = join(recovered.directory, "devices.db");
      const store = new HubStore(devices, { relayFile: owners });
      try {
        expect(local.phoneCredentials.verify(w.phone.token)?.id).toBe(w.phone.credential.id);
        expect(store.view(w.phone.credential.id).map((d) => d.machine)).toEqual(["laptop"]);
        expect(graph.prepare("SELECT 1 FROM phone_credentials").get()).toBeUndefined();
        expect(graph.prepare("SELECT text FROM idea_findings").get()?.text).toBe("first finding");
        const relay = new HubPeerRelay(graph, owners, devices);
        expect(relay.poll("hub", w.token, [w.pane], []).messages).toEqual([]);
        expect(graph.prepare("SELECT id,state FROM relay_peer_delivery").all()).toEqual([{ id, state: "picked-up" }]);
        expect(graph.prepare("SELECT read_at FROM messages").get()?.read_at).toBeTypeOf("number");
        expect(existsSync(join(recovered.directory, "authority.db"))).toBe(false);
      } finally {
        graph.close();
        local.close();
        store.close();
      }
      verifyHubCheckpoint(saved.directory, saved.sha256);
    });

    it("prevents out-of-order installation, competing hubs and a change of generation", async () => {
      const w = await fixture();
      expect(w.install).toThrow();
      expect(existsSync(w.graph)).toBe(false);
      w.activate();
      expect(() => installWorkstreams(w.home, w.index, { ...w.pair, sha256: "0".repeat(64) })).toThrow(/generation/);
      const registry = w.openLocal();
      try {
        registry.createWorkstream("independent", null, 3);
      } finally {
        registry.close();
      }
      expect(w.install).toThrow(/independent/);
      expect(existsSync(w.graph)).toBe(false);
    });

    it.each(["before", "after"])(
      "recovers a lost reply %s the installation commits",
      async (timing) => {
        const w = await fixture();
        w.activate();
        const child = spawnSync(
          process.execPath,
          [
            "--input-type=module",
            "-e",
            `
     import {DatabaseSync} from 'node:sqlite';
     const previous=DatabaseSync.prototype.exec;
     DatabaseSync.prototype.exec=function(sql){
       if(sql==='COMMIT' && this.location()?.endsWith("authority.db")){
         if(process.env.TIME==="after")previous.call(this,sql);
         process.kill(process.pid,"SIGKILL");
       }
       return previous.call(this,sql);
     };
     process.argv.splice(1,0,"scripts/hub-machine-registry.ts");
     await import("./scripts/hub-machine-registry.ts");
   `,
            "install-workstreams",
            w.home,
            w.index.image,
            "--sha256",
            w.index.sha256,
            w.pair.image,
            "--sha256",
            w.pair.sha256,
          ],
          { env: { HOME: w.home, PATH: w.home, TIME: timing }, encoding: "utf8", timeout: 10000 },
        );
        expect(child.signal, child.stderr).toBe("SIGKILL");
        expect(child.stdout).toBe("");
        expect(() => reserveServiceProfile()).toThrow();
        const ready = w.install();
        expect(w.install()).toEqual(ready);
        const service = w.open();
        try {
          expect(service.post()).toBeTruthy();
        } finally {
          service.close();
        }
      },
      15000,
    );

    it("refuses to attach a cloned database even if all the IDs still match", async () => {
      const w = await fixture();
      w.activate();
      w.install();
      renameSync(w.graph, w.path("old"));
      copyFileSync(w.path("old"), w.graph);
      expect(w.install).toThrow(/Replaced/);
      expect(w.open).toThrow(/Replaced/);
      await expect(checkpointHub(w.home, w.path("bad"))).rejects.toThrow(/Replaced/);
      expect(existsSync(w.path("bad"))).toBe(false);
    });

    it("keeps the checkpoint exclusive and releases every earlier reservation on a busy graph", async () => {
      const w = await fixture();
      w.activate();
      w.install();
      const graph = new DatabaseSync(w.graph);
      try {
        graph.exec("BEGIN IMMEDIATE");
        await expect(checkpointHub(w.home, w.path("blocked"))).rejects.toThrow(/locked/);
        graph.exec("ROLLBACK");
        const saving = checkpointHub(w.home, w.path("ok"));
        try {
          expect(() => graph.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE")).toThrow(/locked/);
        } finally {
          await saving;
        }
      } finally {
        graph.close();
      }
    });

    it("refuses a graph with a changed directory, missing decision or incorrect configured digest", async () => {
      const w = await fixture();
      w.activate();
      w.install();
      w.env();
      vi.stubEnv("AM_HUB_WORKSTREAMS_SHA256", "f".repeat(64));
      expect(() => reserveServiceProfile()).toThrow(/configuration/);
      const ledger = join(config(w.home), "writer", "decisions.db");
      renameSync(ledger, w.path("decision"));
      expect(w.open).toThrow();
      renameSync(w.path("decision"), ledger);
      const db = new DatabaseSync(w.devices);
      try {
        db.exec("UPDATE transfer_record SET state='rejected'");
      } finally {
        db.close();
      }
      expect(w.open).toThrow(/mismatch/);
      await expect(checkpointHub(w.home, w.path("bad"))).rejects.toThrow(/mismatch/);
    });

    it.each(["omit", "switch", "history"])(
      "refuses inconsistent sets with recomputed manifests: %s",
      async (failure) => {
        const w = await fixture();
        w.activate();
        w.install();
        const service = w.open();
        try {
          service.post();
        } finally {
          service.close();
        }
        const checkpoint = await checkpointHub(w.home, w.path("set"));
        const path = (name: string) => join(checkpoint.directory, name);
        const manifest = path("hub-checkpoint.json");
        const metadata = JSON.parse(readFileSync(manifest, "utf8"));
        if (failure === "omit") {
          rmSync(path("workstreams.db"));
          metadata.files.pop();
          metadata.version = 1;
        } else {
          const db = new DatabaseSync(path(failure === "history" ? "relay-owners.db" : "workstreams.db"));
          try {
            if (failure === "history") db.exec("DELETE FROM relay_chat_links");
            else db.prepare("UPDATE workstream_binding SET instance=?").run(randomUUID());
          } finally {
            db.close();
          }
        }
        for (const f of metadata.files) f.sha256 = hash(readFileSync(path(f.name)));
        writeFileSync(manifest, JSON.stringify(metadata) + "\n");
        const pin = hash(readFileSync(manifest));
        expect(() => recoverHub(checkpoint.directory, pin, w.path("unsafe"))).toThrow(
          /Mismatched|Incomplete|chat history/,
        );
        expect(existsSync(w.path("unsafe"))).toBe(false);
      },
    );
  },
);
