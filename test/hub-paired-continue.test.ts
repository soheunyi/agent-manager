import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { it, expect, vi, afterEach } from "vitest";
import { heldHub, startDesktop } from "./fixtures/heldHub.ts";
import { checkGraph, checkGraphLinks } from "../server/hubWorkstreams.ts";
import type { Snapshot, PeerHeldSummaryView } from "../shared/types.ts";

afterEach(() => vi.unstubAllEnvs());
it.skipIf(!DatabaseSync.prototype.serialize || !DatabaseSync.prototype.deserialize)(
  "keeps hub holds separate and releases only the inspected message via the authenticated desktop",
  async () => {
    for (const k of ["AM_REGISTRY", "AM_HUB_WORKSTREAMS_SHA256"]) vi.stubEnv(k, undefined);
    const w = await heldHub();
    const child = spawn(process.execPath, ["--input-type=module", "-e", startDesktop], {
      env: w.env,
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    });
    const handles: DatabaseSync[] = [];
    const open = (file: string) => {
      const d = new DatabaseSync(file);
      handles.push(d);
      return d;
    };
    try {
      const ready = await Promise.race([
        once(child, "message"),
        once(child, "exit").then(() => {
          throw new Error("Hub startup failed");
        }),
      ]);
      const url = "http://127.0.0.1:" + ready[0] + "/api/";
      const token = readFileSync(join(w.home, ".config/agent-manager/token"), "utf8").trim();
      const api = (path: string, body?: unknown, auth = token) =>
        fetch(url + path, {
          method: body ? "POST" : "GET",
          headers: { authorization: "Bearer " + auth, "content-type": "application/json" },
          body: body ? JSON.stringify(body) : undefined,
        });
      const send = async (text: string, wake = true) => {
        const r = await api("act/peer-send", {
          actor: "codex-thread:sender",
          toIdea: w.target,
          text,
          wake,
          idempotencyKey: randomUUID(),
        });
        expect(r.status).toBe(202);
        return r.json();
      };
      for (let i = 0; i < 6; i++) await send("update " + i);
      const first = await send("inspect this"),
        second = await send("another hold");
      await send("later", false);
      const snap = (await (await api("snapshot")).json()) as Snapshot;
      expect(snap.hubMailWorkstreams).toEqual([{ id: w.ws, name: "Travel rehearsal" }]);
      expect(snap.workstreams).toEqual([]);
      expect(snap.peerEdgeCounts?.[w.ws]?.held).toBe(2);
      expect(JSON.stringify(snap)).not.toContain("inspect this");
      const h = snap.peerHeldExchanges!.find((x) => x.id === first.exchange.id)!;
      const path = "peer-edges/" + encodeURIComponent(h.edgeKey);
      const list = await (await api("workstreams/" + w.ws + "/peer-edges")).json();
      expect(list.heldCount).toBe(2);
      const activity = await (await api(path + "/activity?limit=1&held=" + h.id)).json();
      expect(activity.exchanges.map((e: { text: string }) => e.text)).toEqual(["inspect this", "later"]);
      const graph = open(w.graph),
        ledger = open(w.owners),
        codex = open(w.codex);
      expect((await api(path + "/mark-read", { upToExchangeId: h.id })).status).toBe(200);
      expect(graph.prepare("SELECT 1 FROM messages WHERE read_at IS NOT NULL").get()).toBeUndefined();
      const resume = (held: PeerHeldSummaryView, auth = token, changes = {}) =>
        api(
          "peer-exchanges/" + held.id + "/continue",
          { exchangeId: held.exchangeId, expectedPausedRevision: held.pausedRevision, ...changes },
          auth,
        );
      for (const auth of [w.laptop, w.phone, w.token]) expect((await resume(h, auth)).status).toBe(401);
      expect((await resume(h, token, { peerExchangeId: second.exchange.id })).status).toBe(400);
      expect((await resume(h, token, { expectedPausedRevision: first.pausedRevision })).status).toBe(409);
      expect((await resume(h, token, { exchangeId: randomUUID() })).status).toBe(409);
      ledger
        .prepare("INSERT INTO transfers VALUES('pending',?,0,'laptop','hub','r','refs/relay/test','pending')")
        .run(w.peer);
      expect((await resume(h)).status).toBe(409);
      ledger.exec(
        "UPDATE transfers SET state='cancelled' WHERE id='pending';UPDATE owners SET generation=1 WHERE owner='laptop'",
      );
      codex.exec("UPDATE threads SET archived=1");
      expect((await resume(h)).status).toBe(409);
      codex.exec("UPDATE threads SET archived=0");
      graph.prepare("UPDATE ideas SET parent_id=NULL WHERE id=?").run(w.target);
      expect((await resume(h)).status).toBe(403);
      graph.prepare("UPDATE ideas SET parent_id=? WHERE id=?").run(w.idea, w.target);
      expect(graph.prepare("SELECT count(*) n FROM relay_peer_delivery WHERE state='held'").get()?.n).toBe(2);
      const responses = await Promise.all([resume(h), resume(h)]);
      expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
      const ok = await responses.find((r) => r.ok)!.json();
      expect(ok).toMatchObject({
        totalWakes: 7,
        wakeCount: 6,
        exchange: { id: h.id, status: "released" },
        message: { text: "inspect this" },
      });
      expect(graph.prepare("SELECT count(*) n FROM messages WHERE text='inspect this'").get()?.n).toBe(1);
      expect(graph.prepare("SELECT count(*) n FROM messages WHERE text='another hold'").get()?.n).toBe(0);
      expect(open(w.local).prepare("SELECT 1 FROM peer_exchanges").get()).toBeUndefined();
      const last = (await (await api(path + "/activity")).json()).heldExchanges[0];
      expect(last.id).toBe(second.exchange.id);
      ledger
        .prepare(
          "INSERT INTO relay_chat_links(idea,worktree,machine,pane,binding) VALUES(?,?,'laptop','codex-app:analysis-chat',?)",
        )
        .run(w.target, w.peer, randomUUID());
      expect((await resume(last)).status).toBe(409);
      expect(graph.prepare("SELECT total_wakes FROM peer_wake_chains").get()?.total_wakes).toBe(7);
      checkGraph(graph);
      checkGraphLinks(graph, w.owners);
    } finally {
      for (const db of handles) db.close();
      if (child.exitCode === null && child.signalCode === null) {
        const exit = once(child, "exit");
        child.kill("SIGTERM");
        await exit;
      }
      rmSync(w.root, { recursive: true, force: true });
    }
  },
  30000,
);
