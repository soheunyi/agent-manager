// Authority comes from the original user link and a confirmed ownership
// transfer. Never manufacture a replacement user link or a legacy alias.
import type { DatabaseSync } from "node:sqlite";
import { machineKey } from "../shared/machineIdentity.ts";
import { parseAgent } from "../shared/hubProtocol.ts";
import { currentDirectoryAgent } from "./machineDirectory.ts";
import { enrollmentKey } from "./machineRegistry.ts";
import { pausedChats, relayChatPane, relayEnrollmentFilter, type RelayChat } from "./hubRelayChats.ts";
import { RegistryError } from "./registry.ts";

const denied = () => new RegistryError(409, "Expected a confirmed, current hub Codex handoff on a user-linked idea");

export function acceptedSender(db: DatabaseSync, chat: RelayChat, local?: string, machine: "hub" | "laptop" = "hub") {
  if (
    !db.isTransaction ||
    !local ||
    chat.machine !== machine ||
    !chat.pane.startsWith("codex-app:") ||
    !relayChatPane.test(chat.pane) ||
    chat.binding.startsWith("initial-") ||
    !db.prepare("SELECT 1 FROM peer_owners.sqlite_schema WHERE name='relay_confirmation_devices'").get()
  )
    throw denied();

  const row = db
    .prepare(
      `SELECT d.digest,d.received,d.agents FROM peer_devices.devices d
    JOIN peer_owners.owners o ON o.owner=d.machine
    JOIN peer_owners.active_relay_chats current ON current.worktree=o.worktree AND current.idea=o.idea
      AND current.machine=d.machine AND current.pane=?
    JOIN peer_owners.transfers t ON current.binding=t.id AND t.worktree=o.worktree AND t.destination=o.owner
    JOIN peer_owners.relay_checkpoints c ON c.transfer_id=t.id AND c.challenge IS NOT NULL
    JOIN peer_owners.relay_confirmation_devices p ON p.transfer_id=t.id
    JOIN peer_owners.relay_chat_links start ON start.binding='initial-'||o.worktree AND start.idea=o.idea
    JOIN main.agents a ON a.machine=start.machine AND a.source||':'||a.external_id=start.pane
    JOIN main.hub_agent_keys k ON k.agent_id=a.id AND k.global_key='machine:laptop:'||start.pane
    JOIN main.agent_ideas l ON l.idea_id=o.idea AND l.agent_id=a.id AND l.by='user'
    JOIN main.ideas i ON i.id=l.idea_id AND i.pending IS NOT 'new'
    JOIN main.workstream_threads w ON w.agent_id=a.id AND w.workstream_id=i.workstream_id
    JOIN main.workstreams ws ON ws.id=w.workstream_id
    WHERE o.worktree=? AND o.idea=? AND d.machine=? AND t.id=? AND t.state='accepted'
      AND t.source=? AND t.generation<o.generation AND start.machine='laptop'
      AND a.source='codex-app' AND a.ended_at IS NULL AND a.session_unknown=0
      AND a.role NOT IN ('coordinator','executor','reviewer') AND a.parent_id IS NULL
      AND NOT EXISTS (SELECT 1 FROM main.workstreams WHERE main_agent_id=a.id OR coordinator_id=a.id)
      AND NOT EXISTS (SELECT 1 FROM main.dispatch_workers WHERE agent_id=a.id AND closed_at IS NULL)
      AND NOT EXISTS (SELECT 1 FROM main.agent_ideas x WHERE x.idea_id=o.idea AND x.by='user' AND x.agent_id<>a.id)
      AND NOT EXISTS (SELECT 1 FROM (${pausedChats(db, "peer_owners")}) WHERE machine=d.machine AND pane=?)
      AND NOT EXISTS (SELECT 1 FROM peer_owners.transfers later WHERE later.worktree=t.worktree
        AND later.generation>t.generation AND later.state<>'cancelled')`,
    )
    .get(chat.pane, chat.worktree, chat.idea, machine, chat.binding, machine === "hub" ? "laptop" : "hub", chat.pane);
  if (
    typeof row?.digest !== "string" ||
    typeof row.received !== "number" ||
    enrollmentKey(row.digest) !== local ||
    !relayEnrollmentFilter(db, "peer_owners", row.digest, row.received)(chat)
  )
    throw denied();

  // Return only from the most recent accepted, confirmed hub handoff
  // on this worktree. Cancellations may advance the counter in between.
  if (
    machine === "laptop" &&
    !db
      .prepare(
        `SELECT 1 FROM peer_owners.transfers back
    JOIN peer_owners.transfers prior ON prior.worktree=back.worktree AND prior.generation=(
      SELECT max(generation) FROM peer_owners.transfers
      WHERE worktree=back.worktree AND generation<back.generation AND state='accepted')
    JOIN peer_owners.relay_chat_links link ON link.binding=prior.id AND link.worktree=prior.worktree
    JOIN peer_owners.relay_checkpoints cp ON cp.transfer_id=prior.id AND cp.confirmed_at>0 AND cp.challenge IS NOT NULL
    JOIN peer_owners.relay_confirmation_devices pin ON pin.transfer_id=prior.id
    WHERE back.id=? AND prior.destination='hub' AND prior.source='laptop'
      AND link.machine='hub' AND link.idea=? AND link.pane GLOB 'codex-app:*'`,
      )
      .get(chat.binding, chat.idea)
  )
    throw denied();
  const id = currentDirectoryAgent(db, machine, chat.pane, "peer_devices");
  if (
    !id ||
    !JSON.parse(String(row.agents))
      .map(parseAgent)
      .some(
        (a: ReturnType<typeof parseAgent>) =>
          a.pane === chat.pane && ["recent", "active", "working"].includes(a.status),
      )
  )
    throw denied();

  if (machine === "laptop" && db.prepare("SELECT 1 FROM main.hub_origin_agents WHERE agent_id=?").get(id))
    throw denied();
  const key = machineKey(machine, chat.pane);
  if (!db.prepare("SELECT 1 FROM main.agents WHERE id=?").get(id)) {
    db.prepare(
      `INSERT INTO main.agents(id,machine,source,kind,product,external_id,created_at,last_seen_at)
      SELECT id,machine,source,kind,product,external_id,created_at,last_seen_at
      FROM peer_devices.directory_agents WHERE id=?`,
    ).run(id);
    db.prepare("INSERT INTO main.hub_agent_keys VALUES(?,?,?,?)").run(id, machine, chat.pane, key);
  }
  if (
    !db
      .prepare(
        `SELECT 1 FROM main.agents a JOIN main.hub_agent_keys k ON k.agent_id=a.id
      WHERE a.id=? AND a.machine=? AND k.machine=a.machine AND k.global_key=? AND k.local_key=?
      AND a.source='codex-app' AND a.kind='codex' AND a.source||':'||a.external_id=k.local_key
      AND a.role='unassigned' AND a.parent_id IS NULL AND a.ended_at IS NULL AND a.session_unknown=0
      AND a.agent_session IS NULL AND a.pane_id IS NULL
      AND NOT EXISTS (SELECT 1 FROM main.workstreams WHERE main_agent_id=a.id OR coordinator_id=a.id)
      AND NOT EXISTS (SELECT 1 FROM main.workstream_threads WHERE agent_id=a.id)
      AND NOT EXISTS (SELECT 1 FROM main.agent_ideas WHERE agent_id=a.id)
      AND NOT EXISTS (SELECT 1 FROM main.dispatch_workers WHERE agent_id=a.id AND closed_at IS NULL)`,
      )
      .get(id, machine, key, chat.pane)
  )
    throw denied();
  return id;
}
