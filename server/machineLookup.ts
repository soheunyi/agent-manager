// Resolve one reported identity in a machine-scoped registry. Never fall back to
// the local pane reader: two machines can report the same pane and session.
import type { DatabaseSync } from "node:sqlite";
import { machineName, parseAgent, type HubAgent } from "../shared/hubProtocol.ts";
import { machineKey } from "../shared/machineIdentity.ts";
import { herdrProduct } from "./snapshot.ts";

export function matchReportIdentity(db: DatabaseSync, machine: string, report: HubAgent): string | undefined {
  if (typeof machine !== "string" || !machineName.test(machine)) throw new Error("Invalid machine");
  const { provider, session, pane, status } = parseAgent(report);
  if (status === "stopped" || status === "unknown") return;
  const desktop = ["codex-app", "claude-app", "agy-app"].includes(provider);
  const product = desktop ? provider : herdrProduct(provider);
  if (!product || (desktop && pane !== provider + ":" + session)) return;
  const key = product + ":" + session;

  // Check the candidate set before filtering by the expected key. An unkeyed
  // second occupant, or a conflicting live session on another pane, is unsafe.
  const query = `SELECT a.id,a.machine,a.kind,a.product,a.pane_id,a.agent_session,a.session_unknown,
      k.machine AS mapped_machine,k.local_key,k.global_key
    FROM agents a LEFT JOIN hub_agent_keys k ON k.agent_id=a.id
    WHERE a.ended_at IS NULL AND (a.machine=? OR k.machine=?) AND `;
  const rows = desktop
    ? db.prepare(query + "a.source=? AND a.external_id=? LIMIT 2").all(machine, machine, provider, session)
    : db
        .prepare(
          query +
            `a.source='herdr' AND (a.pane_id=? OR
        (a.agent_session=? AND (a.product=? OR (a.product IS NULL AND a.kind=?)))) LIMIT 2`,
        )
        .all(machine, machine, pane, session, product, provider);
  const row = rows[0];
  if (
    rows.length !== 1 ||
    !row ||
    typeof row.id !== "string" ||
    !row.id ||
    row.machine !== machine ||
    row.mapped_machine !== machine ||
    row.local_key !== key ||
    row.global_key !== machineKey(machine, key)
  )
    return;
  if (
    !desktop &&
    (row.pane_id !== pane ||
      row.kind !== provider ||
      row.agent_session !== session ||
      row.session_unknown !== 0 ||
      (row.product !== null && row.product !== product))
  )
    return;
  return row.id;
}
