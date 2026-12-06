// Read-only M4a remote herdr host inventory & honest reachability panel.
// Strictly read-only: displays host reachability, explicit workstream associations,
// stale age metadata, and host-qualified remote agent observations without steering actions.

import type {
  RemoteAgentView,
  RemoteHostHistoryState,
  RemoteHostReachability,
  RemoteHostView,
  RemoteInventorySnapshot,
  WorkstreamView,
} from "../../shared/types.ts";
import { ago } from "./format.ts";

export const REACHABILITY_LABEL: Record<RemoteHostReachability, string> = {
  never_probed: "never probed",
  online: "online",
  ssh_reachable_herdr_unavailable: "SSH ok · herdr unavailable",
  transport_unreachable: "transport unreachable",
  auth_failed: "auth failed",
  host_key_error: "host key error",
  disabled: "disabled",
  removed: "removed",
};

export const HISTORY_LABEL: Record<RemoteHostHistoryState, string> = {
  never_probed: "never probed",
  never_online: "never reached",
  previously_online: "previously online",
  online: "online",
};

export function formatInventoryAge(ageMs: number | null): string {
  if (ageMs === null) return "no successful scan yet";
  const sec = Math.max(0, Math.round(ageMs / 1000));
  if (sec < 60) return `${sec}s old`;
  const min = Math.round(sec / 60);
  if (min < 60) return `${min}m old`;
  const hrs = Math.round(min / 60);
  if (hrs < 48) return `${hrs}h old`;
  return `${Math.round(hrs / 24)}d old`;
}

export function reachabilityClass(r: RemoteHostReachability): string {
  if (r === "online") return "rh-ok";
  if (r === "never_probed" || r === "disabled" || r === "removed") return "rh-muted";
  if (r === "ssh_reachable_herdr_unavailable") return "rh-warn";
  return "rh-bad";
}

function workstreamName(id: string, workstreams: WorkstreamView[]): string {
  return workstreams.find((w) => w.id === id)?.name ?? id;
}

export interface RemoteHostsProps {
  inventory: RemoteInventorySnapshot | undefined;
  workstreams: WorkstreamView[];
  now: number;
}

export function RemoteHosts({ inventory, workstreams, now }: RemoteHostsProps) {
  if (!inventory) return null;
  const hasNotice = Boolean(inventory.configError || inventory.machineListError || inventory.hub.role === "standby");
  if (inventory.machines.length === 0 && !hasNotice) return null;

  const agentsByMachine = new Map<string, RemoteAgentView[]>();
  for (const agent of inventory.agents) {
    const list = agentsByMachine.get(agent.machineId);
    if (list) list.push(agent);
    else agentsByMachine.set(agent.machineId, [agent]);
  }

  return (
    <section className="remote-hosts" aria-label="Remote herdr hosts (read-only)">
      <div className="remote-hosts-head">
        <div className="remote-hosts-title-row">
          <h2>Remote hosts</h2>
          <span className="remote-badge rh-muted">read-only</span>
          <span className={`remote-badge ${inventory.hub.role === "active" ? "rh-ok" : "rh-warn"}`}>
            hub: {inventory.hub.observer} ({inventory.hub.role})
          </span>
        </div>
        <span className="remote-hosts-summary">
          {inventory.machines.length} host{inventory.machines.length === 1 ? "" : "s"} · {inventory.agents.length} remote agent
          {inventory.agents.length === 1 ? "" : "s"}
        </span>
      </div>

      {inventory.hub.note && (
        <p className="remote-hosts-note" role="status">
          {inventory.hub.note}
        </p>
      )}
      {inventory.configError && (
        <p className="remote-hosts-error" role="alert">
          Config issue: {inventory.configError}
        </p>
      )}
      {inventory.machineListError && (
        <p className="remote-hosts-error" role="alert">
          Saved machine list unavailable: {inventory.machineListError}
        </p>
      )}

      {inventory.machines.length > 0 && (
        <ul className="remote-host-list">
          {inventory.machines.map((host) => (
            <RemoteHostCard
              key={host.machineId}
              host={host}
              agents={agentsByMachine.get(host.machineId) ?? []}
              workstreams={workstreams}
              now={now}
            />
          ))}
        </ul>
      )}
    </section>
  );
}

function RemoteHostCard({
  host,
  agents,
  workstreams,
  now,
}: {
  host: RemoteHostView;
  agents: RemoteAgentView[];
  workstreams: WorkstreamView[];
  now: number;
}) {
  return (
    <li className={`remote-host-card ${host.stale ? "is-stale" : ""}`} data-machine-id={host.machineId}>
      <div className="remote-host-top">
        <div className="remote-host-ident">
          <strong>{host.label}</strong>
          {host.previousLabel && host.renamedAt && (
            <span className="remote-meta">renamed from {host.previousLabel}</span>
          )}
          {host.target && <code className="remote-target">{host.target}</code>}
          {host.session && <span className="remote-meta">session: {host.session}</span>}
        </div>
        <div className="remote-host-badges">
          <span className={`remote-badge ${reachabilityClass(host.reachability)}`}>
            {REACHABILITY_LABEL[host.reachability]}
          </span>
          {host.historyState === "previously_online" && (
            <span className="remote-badge rh-warn">{HISTORY_LABEL[host.historyState]}</span>
          )}
          {host.stale && <span className="remote-badge rh-warn">stale · {formatInventoryAge(host.inventoryAge)}</span>}
          {host.inFlight && <span className="remote-badge rh-muted">probing</span>}
        </div>
      </div>

      <div className="remote-host-meta">
        <span>observer: {host.observer}</span>
        <span>check: {host.checkType}</span>
        <span>
          host key: {host.hostKeyStatus}
          {host.observedHostKeyFingerprint &&
          host.trustedHostKeyFingerprint &&
          host.observedHostKeyFingerprint !== host.trustedHostKeyFingerprint
            ? ` (trusted ${host.trustedHostKeyFingerprint}, observed ${host.observedHostKeyFingerprint})`
            : ""}
        </span>
        <span>last ok: {host.lastOkAt !== null ? ago(host.lastOkAt, now) : "never"}</span>
        <span>last attempt: {host.lastAttemptAt !== null ? ago(host.lastAttemptAt, now) : "never"}</span>
        {host.failureCategory && <span className="remote-failure">category: {host.failureCategory}</span>}
      </div>

      {host.workstreamIds.length > 0 && (
        <div className="remote-host-workstreams">
          <span className="remote-meta">workstreams:</span>
          {host.workstreamIds.map((wsId) => (
            <span key={wsId} className="remote-badge rh-muted">
              {workstreamName(wsId, workstreams)}
            </span>
          ))}
        </div>
      )}

      {host.lastError && <p className="remote-host-err">{host.lastError}</p>}

      {agents.length > 0 && (
        <ul className="remote-agent-list">
          {agents.map((a) => (
            <li key={a.qualifiedId} className={`remote-agent-row ${a.stale ? "is-stale" : ""}`}>
              <span className={`dot s-${a.status}`} title={a.status} />
              <span className="remote-agent-title">{a.title}</span>
              <span className="remote-agent-meta">
                <code>{a.paneId}</code> · {a.kind} · {a.status}
                {a.cwd ? ` · ${a.cwd}` : ""}
                {a.stale ? ` · stale (${formatInventoryAge(a.inventoryAge)})` : ""}
              </span>
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}
