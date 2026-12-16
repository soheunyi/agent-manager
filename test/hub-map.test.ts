import { spawn } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it, expect, describe, vi, afterEach } from "vitest";
import { heldHub, startDesktop } from "./fixtures/heldHub.ts";
import { hubMap } from "../server/hubMap.ts";
import { transferSource } from "../server/registryCutover.ts";
import { retireHub } from "../server/hubRecovery.ts";
import { lockProfile } from "../server/registryWriter.ts";
import type { HubMapView, MapEdit } from "../shared/hubMap.ts";

let root: string | undefined;
afterEach(() => {
  vi.unstubAllEnvs();
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

async function fixture() {
  vi.stubEnv("AM_REGISTRY", undefined);
  const w = await heldHub();
  root = w.root;
  vi.stubEnv("HOME", w.home);
  const open = () => {
    const db = new DatabaseSync(w.graph);
    db.prepare("ATTACH DATABASE ? AS peer_owners").run(w.owners);
    return db;
  };
  const restore = async () => {
    const db = open();
    const { transfer, backup } = db.prepare("SELECT transfer,backup FROM workstream_binding").get()!;
    try {
      const id = randomUUID();
      db.prepare("INSERT INTO peer_owners.transfers VALUES(?,?,1,'hub','laptop','r','ref','accepted')").run(id, w.tree);
      db.prepare(
        "INSERT INTO peer_owners.relay_chat_links(idea,worktree,machine,pane,binding) VALUES(?,?,'laptop','codex-app:back',?)",
      ).run(w.idea, w.tree, id);
      db.prepare("UPDATE peer_owners.owners SET owner='laptop',generation=2 WHERE worktree=?").run(w.tree);
    } finally {
      db.close();
    }
    const source = join(w.root, "source"),
      save = join(w.root, "final");
    const { receipt } = await retireHub(w.home, save, String(transfer));
    vi.stubEnv("HOME", source);
    transferSource(source, join(w.root, "a"), String(backup), String(transfer), {
      op: "restore",
      image: join(save, "workstreams.db"),
      receipt,
    });
    return new DatabaseSync(join(source, ".config/agent-manager/registry.db"), { readOnly: true });
  };
  return { ...w, open, restore };
}

describe.skipIf(!DatabaseSync.prototype.deserialize)("mounted map", () => {
  it("uses only desktop authority, rejects stale updates, and replays the complete map on restoration", async () => {
    const w = await fixture();
    const child = spawn(process.execPath, ["--input-type=module", "-e", startDesktop], {
      env: w.env,
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    });
    let addedRoot = "";
    let created = "",
      link = "";
    try {
      const [port] = await Promise.race([
        once(child, "message"),
        once(child, "exit").then(() => {
          throw Error("startup failed");
        }),
      ]);
      const url = "http://127.0.0.1:" + port + "/api/";
      const token = readFileSync(join(w.home, ".config/agent-manager/token"), "utf8").trim();
      const path = "workstreams/" + w.ws + "/hub-map";
      const api = (body?: unknown, auth = token, route = path) =>
        fetch(url + route, {
          method: body ? "POST" : "GET",
          headers: { authorization: "Bearer " + auth, "content-type": "application/json" },
          body: body ? JSON.stringify(body) : undefined,
        });
      let map: HubMapView = await (await api()).json();
      expect(map.ws.id).toBe(w.ws);
      expect(map.routes).toContainEqual({ node: w.idea, machine: "hub", pane: "codex-app:sender", paused: 0 });
      const add = { revision: map.revision, edit: { op: "add", node: w.ws, name: "Evidence" } };
      for (const auth of [w.laptop, w.phone, w.token]) {
        expect((await api(undefined, auth)).status).toBe(401);
        expect((await api(add, auth)).status).toBe(401);
      }
      const concurrent = await Promise.all([api(add), api(add)]);
      expect(concurrent.map((r) => r.status).sort()).toEqual([200, 409]);
      map = await concurrent.find((r) => r.ok)!.json();
      created = map.ideas.find((i) => i.name === "Evidence")!.id;
      const commit = async (edit: MapEdit) => {
        const response = await api({ revision: map.revision, edit });
        expect(response.status).toBe(200);
        map = await response.json();
      };
      await commit({
        op: "edit",
        node: created,
        name: "Remote review",
        status: "active",
        description: "Only on graph",
      });
      await commit({ op: "rename", node: w.ws, name: "Travel review" });
      await commit({ op: "link", node: created, other: w.idea, approve: true });
      link = map.links[0]!.id;
      await commit({ op: "link", node: w.idea, other: created, approve: false });
      await commit({ op: "link", node: w.idea, other: created, approve: true });
      await commit({ op: "finding", node: created, text: "Graph evidence" });
      await commit({ op: "finding", node: w.ws, text: "Root evidence" });
      expect(map.ideas.find((i) => i.id === created)?.latestFinding?.text).toBe("Graph evidence");
      expect(await (await api()).json()).toEqual(map);
      const catalog = (await (await api(undefined, token, "snapshot")).json()).hubCatalogRevision;
      const create = () =>
        api({ revision: catalog, edit: { op: "create", name: "Second workspace" } }, token, "workstreams/new/hub-map");
      const newRoot = await (await create()).json();
      addedRoot = newRoot.ws.id;
      expect(newRoot.ws).toMatchObject({ name: "Second workspace", threadIds: [], mainId: null, coordinatorId: null });
      expect((await create()).status).toBe(409);
      expect(
        (
          await api(
            { revision: newRoot.revision, edit: { op: "add", node: addedRoot, name: "Extra" } },
            token,
            "workstreams/" + addedRoot + "/hub-map",
          )
        ).status,
      ).toBe(200);
      const local = await (await api(undefined, token, "snapshot")).json();
      expect(local.workstreams).toEqual([]);
      expect(JSON.stringify(local)).not.toContain("Graph evidence");
      expect((await api(undefined, token, "ideas/" + created)).status).toBe(404);
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        const end = once(child, "exit");
        child.kill("SIGTERM");
        await end;
      }
    }
    const db = await w.restore();
    try {
      expect(db.prepare("SELECT name FROM ideas WHERE workstream_id=?").get(addedRoot)).toEqual({ name: "Extra" });
      expect(db.prepare("SELECT name,coordinator_id FROM workstreams WHERE id=?").get(w.ws)).toEqual({
        name: "Travel review",
        coordinator_id: null,
      });
      expect(db.prepare("SELECT name,status,description FROM ideas WHERE id=?").get(created)).toEqual({
        name: "Remote review",
        status: "active",
        description: "Only on graph",
      });
      expect(db.prepare("SELECT id,status,revision FROM idea_links").get()).toEqual({
        id: link,
        status: "approved",
        revision: 3,
      });
      expect(db.prepare("SELECT text FROM idea_findings ORDER BY id").all()).toEqual([
        { text: "Graph evidence" },
        { text: "Root evidence" },
      ]);
      expect(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='hub_map_edits'").get()).toBeUndefined();
    } finally {
      db.close();
    }
  }, 20000);
  it("rejects other workstreams, unsafe links, unapproved edits, role changes, incomplete writes and pending handoffs", async () => {
    const w = await fixture(),
      db = w.open();
    try {
      const { revision } = hubMap(db, w.ws);
      const edit = (op: string, node: string, extra = {}) =>
        hubMap(db, w.ws, { revision, edit: { op, node, ...extra } });
      expect(() => edit("link", w.idea, { other: w.target, approve: true })).toThrow(/parent/);
      expect(() => edit("rename", w.ws, { name: "test", coordinatorId: "original" })).toThrow(/fields/);
      expect(() => edit("coordinator", w.ws, { id: "original" })).toThrow();
      expect(() => edit("finding", w.target, { text: "bad\0text" })).toThrow();
      const other = randomUUID(),
        outside = randomUUID();
      db.prepare("INSERT INTO workstreams(id,name,created_at) VALUES(?,'test',1)").run(other);
      db.prepare("INSERT INTO ideas(id,workstream_id,name,created_at,updated_at) VALUES(?,?,'other',1,1)").run(
        outside,
        other,
      );
      expect(() => edit("link", w.idea, { other: outside, approve: true })).toThrow(/Unknown/);
      expect(() => edit("finding", outside, { text: "no" })).toThrow(/Unknown/);
      db.prepare("UPDATE ideas SET pending='new' WHERE id=?").run(w.target);
      expect(() => edit("add", w.target, { name: "child" })).toThrow(/proposal/);
      expect(() => edit("resolve", w.target, { accept: false })).toThrow(/linked/);
      db.prepare("INSERT INTO peer_owners.transfers VALUES('pending',?,0,'laptop','hub','r','ref','pending')").run(
        w.peer,
      );
      expect(() => edit("resolve", w.target, { accept: true })).toThrow(/handoff/);
      db.exec("UPDATE peer_owners.transfers SET state='cancelled' WHERE id='pending'");
      const accepted = edit("resolve", w.target, { accept: true });
      expect(accepted.ideas.find((i) => i.id === w.target)?.pending).toBeNull();
      db.exec("CREATE TRIGGER inject BEFORE INSERT ON hub_map_edits BEGIN SELECT RAISE(ABORT,'journal failed'); END");
      expect(() =>
        hubMap(db, w.ws, { revision: accepted.revision, edit: { op: "finding", node: w.ws, text: "fail" } }),
      ).toThrow(/journal failed/);
      expect(hubMap(db, w.ws)).toEqual(accepted);
    } finally {
      db.close();
    }
  });
  it("keeps the laptop sealed when a signed graph has unrecorded changes alongside a valid operation", async () => {
    const w = await fixture(),
      db = w.open();
    try {
      hubMap(db, w.ws, { revision: hubMap(db, w.ws).revision, edit: { op: "rename", node: w.ws, name: "legitimate" } });
      db.exec("UPDATE ideas SET status='done'");
    } finally {
      db.close();
    }
    await expect(w.restore()).rejects.toThrow(/changed workstream graph/);
    const lock = lockProfile(false);
    try {
      expect(lock.held).toMatchObject({ transfer: "sealed" });
    } finally {
      lock.db.close();
    }
  });
});
