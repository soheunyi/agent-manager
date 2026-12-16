// Resolve one reported identity in a machine-scoped registry. Never fall back to
// the local pane reader: two machines can report the same pane and session.
import type { DatabaseSync } from "node:sqlite";
import { machineName, parseAgent, type HubAgent } from "../shared/hubProtocol.ts";
import { machineKey } from "../shared/machineIdentity.ts";
import { herdrProduct } from "./snapshot.ts";

export function matchReportIdentity(db: DatabaseSync, machine: string, report: HubAgent, directory = false, schema: "main" | "peer_devices" = "main"): string | undefined {
  const prefix = directory ? (schema === "main" ? "main.directory_" : "peer_devices.directory_") : "";
  if (typeof machine !== "string" || !machineName.test(machine)) throw new Error("Invalid machine");
  const { provider, session, pane, status } = parseAgent(report);
  if (status === "stopped" || status === "unknown") return;
  const desktop = ["codex-app", "claude-app", "agy-app"].includes(provider);
  const product = desktop ? provider : herdrProduct(provider);
  if (!product || (desktop && pane !== provider + ":" + session)) return;
  const key = product + ":" + session;

  // Discover conflicts by native identity before checking machine keys. A missing
  // machine cannot prove that a second occupant belongs to some other host.
  const query = `SELECT a.id,a.machine,a.kind,a.product,a.pane_id,a.agent_session,a.external_id,a.session_unknown,
      k.machine AS mapped_machine,k.local_key,k.global_key
    FROM ${prefix}agents a LEFT JOIN ${prefix}hub_agent_keys k ON k.agent_id=a.id
    WHERE a.ended_at IS NULL AND `;
  const candidates = desktop
    ? db.prepare(query + "a.source=? AND a.external_id=?").all(provider, session)
    : db.prepare(query + "a.source='herdr' AND (a.pane_id=? OR a.agent_session=?)").all(pane, session);

  // Legacy rows can use agy or agy-cli for Antigravity. Compare canonical
  // products for the session conflict check as well as the selected row.
  const rows = candidates.filter((row) => {
    const nativeProduct = typeof row.kind === "string" ? herdrProduct(row.kind) : null;
    if (!desktop && row.pane_id !== pane && nativeProduct && nativeProduct !== product && row.product !== product) {
      return false;
    }
    return (
      typeof row.machine !== "string" ||
      !machineName.test(row.machine) ||
      row.machine === machine ||
      row.mapped_machine === machine
    );
  });
  const row = rows[0];
  if (
    rows.length !== 1 ||
    !row ||
    typeof row.id !== "string" ||
    !row.id ||
    row.machine !== machine ||
    row.mapped_machine !== machine ||
    row.local_key !== key ||
    row.global_key !== machineKey(machine, key) ||
    row.session_unknown !== 0 ||
    (row.product !== null && row.product !== product)
  )
    return;
  if (desktop) {
    if (
      typeof row.kind !== "string" ||
      row.kind + "-app" !== provider ||
      row.pane_id !== null ||
      row.agent_session !== null
    )
      return;
  } else if (
    typeof row.kind !== "string" ||
    herdrProduct(row.kind) !== product ||
    row.pane_id !== pane ||
    row.agent_session !== session ||
    row.external_id !== null
  )
    return;
  return row.id;
}
