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

export function acceptedSender(db: DatabaseSync, chat: RelayChat, local?: string) {
  if (
    !db.isTransaction ||
    !local ||
    chat.machine !== "hub" ||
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
    WHERE o.worktree=? AND o.idea=? AND d.machine='hub' AND t.id=? AND t.state='accepted'
      AND t.source='laptop' AND t.generation<o.generation AND start.machine='laptop'
      AND a.source='codex-app' AND a.ended_at IS NULL AND a.session_unknown=0
      AND a.role NOT IN ('coordinator','executor','reviewer') AND a.parent_id IS NULL
      AND NOT EXISTS (SELECT 1 FROM main.workstreams WHERE main_agent_id=a.id OR coordinator_id=a.id)
      AND NOT EXISTS (SELECT 1 FROM main.dispatch_workers WHERE agent_id=a.id AND closed_at IS NULL)
      AND NOT EXISTS (SELECT 1 FROM main.agent_ideas x WHERE x.idea_id=o.idea AND x.by='user' AND x.agent_id<>a.id)
      AND NOT EXISTS (SELECT 1 FROM (${pausedChats(db, "peer_owners")}) WHERE machine='hub' AND pane=?)
      AND NOT EXISTS (SELECT 1 FROM peer_owners.transfers later WHERE later.worktree=t.worktree
        AND later.generation>t.generation AND later.state<>'cancelled')`,
    )
    .get(chat.pane, chat.worktree, chat.idea, chat.binding, chat.pane);
  if (
    typeof row?.digest !== "string" ||
    typeof row.received !== "number" ||
    enrollmentKey(row.digest) !== local ||
    !relayEnrollmentFilter(db, "peer_owners", row.digest, row.received)(chat)
  )
    throw denied();

  const id = currentDirectoryAgent(db, "hub", chat.pane, "peer_devices");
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

  const key = machineKey("hub", chat.pane);
  if (!db.prepare("SELECT 1 FROM main.agents WHERE id=?").get(id)) {
    db.prepare(
      `INSERT INTO main.agents(id,machine,source,kind,product,external_id,created_at,last_seen_at)
      SELECT id,machine,source,kind,product,external_id,created_at,last_seen_at
      FROM peer_devices.directory_agents WHERE id=?`,
    ).run(id);
    db.prepare("INSERT INTO main.hub_agent_keys VALUES(?,'hub',?,?)").run(id, chat.pane, key);
  }
  if (
    !db
      .prepare(
        `SELECT 1 FROM main.agents a JOIN main.hub_agent_keys k ON k.agent_id=a.id
      WHERE a.id=? AND a.machine='hub' AND k.machine=a.machine AND k.global_key=? AND k.local_key=?
      AND a.source='codex-app' AND a.kind='codex' AND a.source||':'||a.external_id=k.local_key
      AND a.role='unassigned' AND a.parent_id IS NULL AND a.ended_at IS NULL AND a.session_unknown=0
      AND a.agent_session IS NULL AND a.pane_id IS NULL
      AND NOT EXISTS (SELECT 1 FROM main.workstreams WHERE main_agent_id=a.id OR coordinator_id=a.id)
      AND NOT EXISTS (SELECT 1 FROM main.workstream_threads WHERE agent_id=a.id)
      AND NOT EXISTS (SELECT 1 FROM main.agent_ideas WHERE agent_id=a.id)
      AND NOT EXISTS (SELECT 1 FROM main.dispatch_workers WHERE agent_id=a.id AND closed_at IS NULL)`,
      )
      .get(id, key, chat.pane)
  )
    throw denied();
  return id;
}
