// Hub operator diagnostic only. Never call setup or the ownership writer from a preview.
import { hasHeldDispatch } from "../server/dispatch/remoteAuthority.ts";
import { lstatSync } from "node:fs";
import { checkDeviceBinding, checkInstance, graphBinding, graphPath, matchBinding } from "../server/hubWorkstreams.ts";
import { checkActiveDecision } from "../server/registryTransfer.ts";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { receivingChatBlockers, relayChatPane } from "../server/hubRelayChats.ts";
import { enrollmentKey } from "../server/machineRegistry.ts";
import { machineName, uniqueId } from "../shared/hubProtocol.ts";

const usage = "Usage: check-relay-chat.ts IDEA SOURCE DESTINATION [WORKTREE TRANSFER CHAT [--confirmed CHECKPOINT_SHA256]] [--phone PHONE_ID] [--peer-workstream WORKSTREAM]";

function read<T>(file: string, inspect: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec("PRAGMA trusted_schema=OFF; BEGIN");
    return inspect(db);
  } finally {
    db.close();
  }
}

// Bracket the device and optional grant checks with independent reads.
// A move (even a canceled return) advances the generation. No write or
// writer lease is granted by observing the same binding twice.
function confirmedRoute(file: string, idea: string, source: string, destination: string,
    tree: string, transfer: string, pane: string, checkpoint: string) {
  return read(file, db => {
    if (hasHeldDispatch(db, tree)) return;
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='relay_confirmation_devices'").get())
      return;
    const row = db.prepare(`SELECT o.generation, t.revision, c.confirmed_at, d.enrollment
      FROM owners o JOIN transfers t ON t.worktree=o.worktree AND t.generation=o.generation-1
      JOIN active_relay_chats a ON a.idea=o.idea AND a.worktree=o.worktree AND a.binding=t.id
      JOIN relay_checkpoints c ON c.transfer_id=t.id
      JOIN relay_confirmation_devices d ON d.transfer_id=t.id
      WHERE o.idea=? AND o.worktree=? AND o.owner=? AND a.machine=o.owner AND a.pane=?
        AND t.id=? AND t.source=? AND t.destination=o.owner AND t.state='accepted'
        AND c.digest=? AND c.challenge IS NOT NULL AND c.location IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM transfers WHERE worktree=o.worktree AND state='pending')
        AND NOT EXISTS (SELECT 1 FROM active_relay_chats other
          WHERE other.machine=a.machine AND other.pane=a.pane AND other.idea<>a.idea)`)
      .get(idea, tree, destination, pane, transfer, source, checkpoint);
    if (!row || typeof row.confirmed_at !== "number" || !Number.isSafeInteger(row.confirmed_at) ||
        row.confirmed_at <= 0 || row.confirmed_at > Date.now()) return;
    return { generation: row.generation, revision: row.revision, confirmedAt: row.confirmed_at, enrollment: row.enrollment };
  });
}

function check(args: string[]) {
  let phone: string | undefined, workstream: string | undefined, checkpoint: string | undefined;
  while (args.length >= 2) {
    const flag = args.at(-2);
    if (flag === "--phone" && phone === undefined) phone = args.splice(-2)[1];
    else if (flag === "--confirmed" && checkpoint === undefined) checkpoint = args.splice(-2)[1];
    else if (flag === "--peer-workstream" && workstream === undefined) workstream = args.splice(-2)[1];
    else break;
  }
  const [idea, source, destination, tree, transfer, pane] = args;
  if (![3, 6].includes(args.length) || !idea || !uniqueId.test(idea) ||
      !source || !machineName.test(source) || !destination || !machineName.test(destination) || source === destination ||
      (checkpoint !== undefined && (args.length !== 6 || !pane?.startsWith("codex-app:") || !/^[0-9a-f]{64}$/.test(checkpoint))) ||
      (workstream !== undefined && !uniqueId.test(workstream)) ||
      (phone !== undefined && !uniqueId.test(phone)) ||
      (args.length === 6 && (!tree || !uniqueId.test(tree) || !transfer || !uniqueId.test(transfer) ||
        !pane || !relayChatPane.test(pane)))) {
    console.error(usage);
    process.exitCode = 2;
    return;
  }
  const root = join(homedir(), ".config", "agent-manager");
  const hub = join(root, "hub");
  const blockers: string[] = [];
  const ledger = join(hub, "relay-owners.db");
  const latest = () => checkpoint && tree && transfer && pane
    ? confirmedRoute(ledger, idea, source, destination, tree, transfer, pane, checkpoint) : undefined;
  const confirmed = latest();
  const routing = checkpoint ? {} : read(ledger, db => {
    const active = db.prepare("SELECT worktree,machine,pane FROM active_relay_chats WHERE idea=?").get(idea);
    const owners = db.prepare(`SELECT o.worktree,o.owner,o.generation,t.id AS pending,t.destination
      FROM owners o LEFT JOIN transfers t ON t.worktree=o.worktree AND t.state='pending'
      WHERE o.idea=? ORDER BY o.worktree`).all(idea);
    if (active && typeof active.worktree === "string" && hasHeldDispatch(db, active.worktree))
      blockers.push("dispatch-conflict");
    if (active && active.machine !== source) blockers.push("wrong-source");
    if (tree && transfer && pane) {
      const owner = owners.find(row => row.worktree === tree);
      if (!active || active.worktree !== tree || owner?.owner !== source) blockers.push("source-binding-mismatch");
      if (!owner || owner.pending !== transfer || owner.destination !== destination ||
          !db.prepare("SELECT 1 FROM transfers WHERE id=? AND source=? AND generation=?").get(transfer, source, owner.generation!)) {
        blockers.push("pending-transfer-mismatch");
      }
      if (db.prepare("SELECT 1 FROM active_relay_chats WHERE machine=? AND pane=? AND idea<>?").get(destination, pane, idea)) {
        blockers.push("chat-in-use");
      }
    } else if (owners.some(row => row.pending)) {
      blockers.push("inspect-pending-transfer");
    }
    return { active: active ?? null, owners };
  });
  read(join(hub, "devices.db"), db => {
    const issues = receivingChatBlockers(db, destination, pane);
    blockers.push(...issues);
    if (issues.includes("destination-not-enrolled")) return;
    if (confirmed) {
      const report = db.prepare("SELECT digest, received FROM devices WHERE machine=?").get(destination)!;
      if (enrollmentKey(String(report.digest)) !== confirmed.enrollment) blockers.push("receiving-enrollment-changed");
      if (typeof report.received !== "number" || report.received <= confirmed.confirmedAt)
        blockers.push("awaiting-post-confirmation-report");
    }
    if (phone && !db.prepare("SELECT 1 FROM grants WHERE machine=? AND phone=?").get(destination, phone)) {
      blockers.push("phone-not-granted");
    }
  });
  const local = process.env.AM_REGISTRY ?? join(root, "registry.db");
  if (workstream) {
    const binding = read(join(hub,"devices.db"),checkDeviceBinding);
    const graph = graphPath(hub);
    if (binding) {
      if (process.env.AM_REGISTRY !== undefined) throw new Error("Expected default profile");
      read(join(root,"writer","authority.db"), db => {
        matchBinding(binding,graphBinding(db));
        checkInstance(db,graph);
      });
      read(join(root,"writer","decisions.db"), db => checkActiveDecision(db,binding));
    } else if (lstatSync(join(hub,"workstreams"),{throwIfNoEntry:false})) {
      throw new Error("Unbound workstream store");
    }
    read(binding ? graph : local, db => {
      matchBinding(binding,graphBinding(db));
      // Peer sends resolve the idea in the hub registry before consulting the chat binding.
      const row = db.prepare("SELECT workstream_id, pending FROM ideas WHERE id=?").get(idea);
      if (!row) blockers.push("peer-idea-missing");
      else if (row.workstream_id !== workstream) blockers.push("peer-workstream-mismatch");
      else if (!db.prepare("SELECT 1 FROM workstreams WHERE id=?").get(workstream)) blockers.push("peer-workstream-missing");
      else if (row.pending === "new") blockers.push("peer-idea-unapproved");

      // A regular registry can exist without the optional delivery table. Never install it here.
      if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='relay_peer_delivery'").get()) {
        blockers.push("peer-storage-missing");
      } else {
        db.prepare("SELECT id,machine,pane,device_digest,state FROM relay_peer_delivery LIMIT 0").all();
      }
    });
  }
  if (phone) {
    read(local, db => {
      if (!db.prepare("SELECT 1 FROM phone_credentials WHERE id=? AND revoked_at IS NULL").get(phone)) {
        blockers.push("phone-inactive");
      }
    });
  }
  if (checkpoint) {
    const end = latest();
    if (!confirmed || !end || confirmed.generation !== end.generation || confirmed.revision !== end.revision ||
        confirmed.confirmedAt !== end.confirmedAt || confirmed.enrollment !== end.enrollment)
      blockers.push("confirmation-not-current");
  }
  console.log(JSON.stringify({ checkOnly: true,
    ...(confirmed && !blockers.length && { generation: confirmed.generation, revision: confirmed.revision,
      confirmedAt: confirmed.confirmedAt, transfer, tree, pane }),
    stage: checkpoint ? "after-confirmation" : pane ? "before-acceptance" : "preview",
    destination, phoneRequested: Boolean(phone), ...(workstream ? { peerRequested: true } : {}), ...routing, blockers }));
  if (blockers.length) process.exitCode = 1;
}

if (import.meta.main) {
  try { check(process.argv.slice(2)); }
  catch {
    console.error("Relay check unavailable. Verify the existing hub databases and reports before continuing.");
    process.exitCode = 2;
  }
}
