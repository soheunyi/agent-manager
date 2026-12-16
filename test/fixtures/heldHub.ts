// Create a temporary, stopped two-machine profile for desktop integration tests.
// Only ever run this function in a dedicated test process.
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { hubEnvironment } from "../../scripts/hub.ts";
import { relayOwnerCommand } from "../../scripts/hub-relay-owner.ts";
import { Registry } from "../../server/registry.ts";
import { backupRegistry } from "../../server/registryBackup.ts";
import { pairGenerations, prepareGeneration } from "../../server/offlineMachineRegistry.ts";
import { sourceHold, transferSource } from "../../server/registryCutover.ts";
import { exportDirectory, hubDecision } from "../../server/registryTransfer.ts";
import { reserveServiceProfile } from "../../server/registryWriter.ts";
import { openHubStore } from "../../server/hubStore.ts";
import { installWorkstreams, graphPath } from "../../server/hubWorkstreams.ts";
import { checksum } from "../../server/relayCheckpoint.ts";
import { enrollmentKey } from "../../server/machineRegistry.ts";

export async function heldHub(legacy = false, previousCoordinator = false) {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), "am-test-held-"));
  const source = join(root, "source"),
    home = join(root, "home");
  const file = (dir: string) => join(dir, ".config/agent-manager/registry.db");
  const hub = join(home, ".config/agent-manager/hub");
  const previous = process.env.HOME;
  try {
    for (const dir of [home, source]) {
      mkdirSync(dir, { mode: 0o700 });
      process.env.HOME = dir;
      reserveServiceProfile().close();
    }
    const reg = new Registry(file(source), { cacheFile: ":memory:" });
    const db = reg.getDatabase();
    db.exec(
      "PRAGMA journal_mode=DELETE; INSERT INTO agents(id,source,kind,product,external_id,created_at,last_seen_at) VALUES('main','codex-app','codex','codex-app','main',1,1),('original','codex-app','codex','codex-app','original',1,1)",
    );
    const ws = reg.createWorkstream("Travel rehearsal", "main", 1).id;
    if (previousCoordinator) {
      db.exec(`INSERT INTO agents(id,source,kind,product,agent_session,pane_id,created_at,last_seen_at)
        VALUES('prior','herdr','codex','codex','laptop-original','w3:p3',1,1)`);
      reg.setCoordinator(ws, "prior");
    }
    const idea = reg.addIdea(ws, "Data checks", "", "user", false).id;
    const target = reg.addIdea(idea, "Analysis", "", "user", false).id;
    reg.setAgentIdea("original", idea, "user");
    if (legacy) {
      for (let i = 0; i < 7; i++)
        reg.peerMailbox.reserveAutoWakeOrHold({
          workstreamId: ws,
          relationship: "child",
          linkId: null,
          linkRevision: null,
          fromIdeaId: ws,
          toIdeaId: idea,
          fromAgentId: "main",
          toAgentId: "original",
          fromIdeaName: "main",
          toIdeaName: "Data checks",
          text: "legacy",
          noReply: true,
          deliveryMode: "inbox_queued",
          idempotencyKey: randomUUID(),
          requestedExchangeId: null,
          createdAt: i + 1,
        });
    }
    db.prepare("VACUUM INTO ?").run(join(root, "copy"));
    reg.close();
    chmodSync(join(root, "copy"), 0o600);
    const empty = new Registry(file(home), { cacheFile: ":memory:" });
    empty.getDatabase().exec("PRAGMA journal_mode=DELETE");
    const phone = empty.phoneCredentials.issue({ label: "test" });
    empty.close();
    const one = await backupRegistry(join(root, "copy"), join(root, "a"));
    const two = await backupRegistry(file(home), join(root, "b"));
    const pair = pairGenerations(
      prepareGeneration(one.backupDir, one.sha256, "laptop", join(root, "one")),
      prepareGeneration(two.backupDir, two.sha256, "hub", join(root, "two")),
      join(root, "pair"),
    );
    const index = exportDirectory(pair, join(root, "index"));
    const { id } = sourceHold(source, one.backupDir, one.sha256);
    const offer = transferSource(source, one.backupDir, one.sha256, id, { op: "offer", pair });
    process.env.HOME = home;
    const store = openHubStore();
    const laptop = store.enroll("laptop"),
      token = store.enroll("hub");
    store.close();
    const devices = join(hub, "devices.db"),
      owners = join(hub, "relay-owners.db");
    for (const path of [devices, owners]) chmodSync(path, 0o600);
    const receipt = hubDecision(home, "reserve", offer, index);
    process.env.HOME = source;
    const seal = transferSource(source, one.backupDir, one.sha256, id, { op: "seal", receipt });
    process.env.HOME = home;
    hubDecision(home, "activate", seal, index);
    installWorkstreams(home, index, pair);
    const tree = randomUUID(),
      peer = randomUUID(),
      transfer = randomUUID();
    const pin = enrollmentKey(checksum(token));
    const ledger = new DatabaseSync(owners);
    for (const [t, node, pane] of [
      [tree, idea, "original"],
      [peer, target, "analysis-chat"],
    ] as const) {
      relayOwnerCommand(ledger, ["register", t, node, "laptop"]);
      relayOwnerCommand(ledger, ["bind", t, "0", "laptop", "codex-app:" + pane]);
    }
    ledger.exec("CREATE TABLE relay_confirmation_devices(transfer_id TEXT PRIMARY KEY,enrollment TEXT)");
    ledger
      .prepare("INSERT INTO transfers VALUES(?,?,0,'laptop','hub','revision','refs/relay/test','accepted')")
      .run(transfer, tree);
    ledger
      .prepare("INSERT INTO relay_checkpoints VALUES(?, 'digest','location','challenge',?)")
      .run(transfer, Date.now() - 1000);
    ledger.prepare("INSERT INTO relay_confirmation_devices VALUES(?,?)").run(transfer, pin);
    ledger
      .prepare(
        "INSERT INTO relay_chat_links(idea,worktree,machine,pane,binding) VALUES(?,?,'hub','codex-app:sender',?)",
      )
      .run(idea, tree, transfer);
    ledger.prepare("UPDATE owners SET owner='hub',generation=1 WHERE worktree=?").run(tree);
    ledger.close();
    const reporter = openHubStore();
    reporter.configureDirectory(index);
    reporter.poll(
      token,
      [{ provider: "codex-app", session: "sender", pane: "codex-app:sender", revision: "rev", status: "active" }],
      [],
      () => false,
    );
    reporter.close();
    mkdirSync(join(home, ".codex"), { mode: 0o700 });
    const codex = join(home, ".codex/state_5.sqlite");
    const state = new DatabaseSync(codex);
    state.exec(`CREATE TABLE threads(id,archived,originator,thread_source,source,agent_nickname,cwd,title,name,model,updated_at_ms,updated_at);
   CREATE TABLE thread_spawn_edges(child_thread_id,parent_thread_id,status);
   INSERT INTO threads(id,archived,originator,thread_source,source) VALUES('sender',0,'Codex Desktop','agent_created_thread','vscode')`);
    state.close();
    const env = {
      ...hubEnvironment(
        { BackendState: "Running", Self: { DNSName: "fixture.test.ts.net", Online: true } },
        "test@example.invalid",
        true,
      ),
      HOME: home,
      CODEX_HOME: join(home, ".codex"),
      TMPDIR: home,
      PATH: home,
      AM_HERDR_SOCKET: join(home, "absent.socket"),
      AM_HUB_DIRECTORY_IMAGE: index.image,
      AM_HUB_DIRECTORY_SHA256: index.sha256,
      AM_HUB_WORKSTREAMS_SHA256: pair.sha256,
      AM_HUB_LOCAL_ENROLLMENT: pin,
    };
    return {
      root,
      home,
      env,
      ws,
      idea,
      target,
      tree,
      peer,
      owners,
      devices,
      local: file(home),
      codex,
      graph: graphPath(hub),
      index,
      laptop,
      phone: phone.token,
      token,
    };
  } finally {
    if (previous === undefined) delete process.env.HOME;
    else process.env.HOME = previous;
  }
}

// Only the forked test process overrides listen. No fixed service ports.
export const startDesktop = `
import net from "node:net"
const listen=net.Server.prototype.listen
net.Server.prototype.listen=function(port,host,...args){
 const obj=typeof port==="object"
 if((obj?port.host:host)!=="127.0.0.1")throw new Error("Expected loopback")
 if((obj?port.port:port)===7777)this.once("listening",()=>process.send(this.address().port))
 return listen.call(this,obj?{...port,port:0}:0,host,...args)
}
await import("./server/main.ts")`;
