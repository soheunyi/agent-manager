import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { relayOwnerCommand } from "../scripts/hub-relay-owner.ts";
import { HubStore } from "../server/hubStore.ts";
import type { HubAgent } from "../shared/hubProtocol.ts";

it.each(["idea first", "direct first", "revision changed", "phone revoked"])(
  "rechecks mixed idea and direct mail on separate reports for the same chat (%s)", scenario => {
    const dir = mkdtempSync(join(tmpdir(), "am-mixed-mail-"));
    const relayFile = join(dir, "owners.db"), devices = join(dir, "devices.db");
    const db = new DatabaseSync(relayFile);
    let store = new HubStore(devices, { relayFile });
    try {
      const token = store.enroll("laptop"), phone = randomUUID(), idea = randomUUID(), tree = randomUUID();
      const chat: HubAgent = {
        pane: "codex-app:a", session: "a", provider: "codex-app", status: "recent", revision: "v1",
      };
      const other = { ...chat, pane: "codex-app:b", session: "b" };
      relayOwnerCommand(db, ["register", tree, idea, "laptop"]);
      relayOwnerCommand(db, ["bind", tree, "0", "laptop", chat.pane]);
      store.grant(phone, "laptop");
      store.poll(token, [chat, other], [], () => true, 0);
      // Queue while offline. Both sends concern the same chat, even though
      // only the direct one carries the last observed revision.
      const direct = (target: HubAgent) => store.queue(phone, "laptop", {
        id: randomUUID(), pane: target.pane, session: target.session,
        revision: target.revision, action: "send", text: "direct",
      }, 60000);
      const byIdea = () => store.queueIdea(phone, idea, randomUUID(), "idea", 60000);
      const first = scenario === "direct first" ? direct(chat) : byIdea();
      const second = scenario === "direct first" ? byIdea() : direct(chat);
      const independent = direct(other);
      const batch = store.poll(token, [chat, other], [], () => true, 61000);
      expect(batch.commands.map(c => c.id)).toEqual([first, independent]);
      store.close();
      store = new HubStore(devices, { relayFile });
      const state = () => store.view(phone, 62000)[0]?.recent.find(c => c.id === second)?.state;
      expect(state()).toBe("waiting");
      const revision = scenario === "revision changed" ? "v2" : "v1";
      const next = store.poll(token, [{ ...chat, revision }, other], [],
        () => scenario !== "phone revoked", 62000);
      const expected = scenario === "revision changed" ? "stale" : scenario === "phone revoked" ? "revoked" : "claimed";
      expect(state()).toBe(expected);
      expect(next.commands.map(c => c.id)).toEqual(expected === "claimed" ? [second] : []);
      expect(store.poll(token, [chat, other], [], () => true, 63000).commands).toEqual([]);
    } finally {
      store.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
