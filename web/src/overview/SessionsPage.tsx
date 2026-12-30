// Every session on this computer and the hosts it can see, under how much of each subscription is left.

import { useMemo, useState, type ReactNode } from "react";
import { REACHABILITY_LABEL } from "../remoteHostText.ts";
import type { ProviderUsage, Snapshot } from "../../../shared/types.ts";
import { authLines } from "../providerAlerts.ts";
import { openAgent } from "../api.ts";
import { Icon } from "../icons.tsx";
import { RemoteHosts } from "../RemoteHosts.tsx";
import { GlyphMark, IconButton } from "./controls.tsx";
import { FrameView, SideToggle, type Frame } from "./Frame.tsx";
import { kindName, since, type World } from "./model.ts";
import { SectionSide } from "./SectionSide.tsx";
import { SessionSheet } from "./SessionSheet.tsx";
import { glyphOf, matchesRow, sessionGroups, STATES, usageOf, type SessionRow, type SessionState } from "./sessions.ts";
import type { Flash } from "./WorkstreamPage.tsx";

export interface SectionProps {
  frame: Frame;
  rail: ReactNode;
  banner: ReactNode;
  snapshot: Snapshot;
  world: World;
  flash: Flash;
  /** Opens a workstream, at one of its Ideas. */
  onPlace: (wsId: string, ideaId: string | null) => void;
}

export function SessionsPage({ frame, rail, banner, snapshot, world, flash, onPlace, onTimeline, notices, noticeOpen }: SectionProps & {
  onTimeline: () => void;
  /** The delivery log of notices. */
  notices: ReactNode;
  /** A notice led here, so its log comes first. */
  noticeOpen: boolean;
}) {
  const { now } = world;
  const [older, setOlder] = useState(false);
  const [state, setState] = useState<SessionState | null>(null);
  const [host, setHost] = useState<string | null>(null);
  const [helpers, setHelpers] = useState(false);
  const [query, setQuery] = useState("");
  /** The session whose sheet is open, by key. */
  const [opened, setOpened] = useState<string | null>(null);
  const every = useMemo(() => sessionGroups(snapshot, world, true), [snapshot, world]);
  const groups = every.map((g) => ({ ...g, rows: g.rows.filter((r) => r.helper === helpers) }));
  const all = groups.flatMap((g) => g.rows);
  const helperCount = every.flatMap((g) => g.rows).filter((r) => r.helper).length;
  // Like the counts beside them, the helpers are shown whatever their age. A search looks at every age too.
  const anyAge = helpers || query.trim() !== "";
  const listed = (r: SessionRow) => (anyAge || r.older === older) && matchesRow(r, query);
  const inAge = all.filter(listed);
  const openedAgent = opened === null ? null : world.agents.find((a) => a.key === opened) ?? null;
  const hosts = [...new Set([...all.map((r) => r.host), ...(snapshot.remoteInventory?.machines ?? []).map((m) => m.label)])];
  const machine = snapshot.remoteInventory?.machines.find((m) => m.label === host);
  const shown = groups
    .map((g) => ({ ...g, rows: g.rows.filter((r) => listed(r) && (state === null || r.state === state) && (host === null || r.host === host)) }))
    .filter((g) => g.rows.length > 0);
  const count = (old: boolean) => every.flatMap((g) => g.rows).filter((r) => !r.helper && r.older === old).length;
  const readOnly = new Set((snapshot.remoteInventory?.machines ?? []).map((m) => m.label));
  const problems = [
    ...snapshot.health.filter((h) => !h.ok).map((h) => `${h.source} could not be read: ${h.error ?? "unknown error"}`),
    ...[snapshot.remoteInventory?.configError, snapshot.remoteInventory?.machineListError].filter((e): e is string => !!e).map((e) => `Remote hosts: ${e}`),
  ];
  const open = (id: string) => {
    openAgent(id).then((r) => flash(`Opened: ${r.opened}`), (err: unknown) => flash(err instanceof Error ? err.message : String(err), true));
  };
  const age = (next: boolean, onlyHelpers = false) => {
    setOlder(next);
    setHelpers(onlyHelpers);
    setState(null);
    setHost(null);
    frame.closeDrawer();
  };
  return (
    <FrameView
      frame={frame}
      rail={rail}
      side={
        <SectionSide
          title="All sessions"
          groups={[
            { rows: [
              { key: "now", label: "Now", count: count(false), current: !helpers && !older && state === null && host === null, onSelect: () => age(false) },
              { key: "timeline", label: "Timeline", current: false, onSelect: onTimeline },
              { key: "older", label: "Older sessions", count: count(true), current: !helpers && older && state === null && host === null, onSelect: () => age(true) },
              ...(helperCount > 0 || helpers ? [{ key: "helpers", label: "Subagents", count: helperCount, current: helpers && state === null && host === null, onSelect: () => age(false, true) }] : []),
            ] },
            { title: "State", rows: STATES.map((s) => ({
              key: s.id, label: s.label, count: inAge.filter((r) => r.state === s.id).length, glyph: glyphOf(s.id), current: state === s.id,
              onSelect: () => {
                setState(state === s.id ? null : s.id);
                frame.closeDrawer();
              },
            })).filter((r) => r.count > 0 || r.current) },
            { title: "Runs on", rows: hosts.map((h) => ({
              key: h, label: readOnly.has(h) ? `${h}, read-only` : h, count: inAge.filter((r) => r.host === h).length, current: host === h,
              onSelect: () => {
                setHost(host === h ? null : h);
                frame.closeDrawer();
              },
            })) },
          ]}
          note="Claude and Codex desktop chats do not always report whether they are working, so they show when they were last seen."
        />
      }
    >
      <main className="ov-main">
        {banner}
        {frame.narrow && <header className="ov-bar"><SideToggle frame={frame} /><div className="ov-bar-title"><strong>All sessions</strong></div></header>}
        <div className="ov-sessions">
          {noticeOpen && notices}
          {problems.map((p) => <p key={p} className="ov-problem" role="alert">{p}</p>)}
          <UsageRow usage={snapshot.usage ?? []} now={now} />
          {machine && (
            <p className="ov-quiet">
              {machine.label} is {REACHABILITY_LABEL[machine.reachability]}{machine.lastOkAt !== null && `, last read ${since(now - machine.lastOkAt)}`}.
              {machine.lastError && ` ${machine.lastError}`}
            </p>
          )}
          <label className="ov-filter">
            <Icon name="search" />
            <input value={query} placeholder="Find a session by its title, agent or app" aria-label="Find a session" onChange={(e) => setQuery(e.target.value)} />
            {query && <IconButton icon="close" label="Clear" onClick={() => setQuery("")} />}
          </label>
          {shown.length === 0 && <p className="ov-quiet">{query.trim() ? `No session matches “${query.trim()}”.` : "No session matches this filter."}</p>}
          {shown.map((g, i) => (
            <section key={g.ws?.id ?? g.host ?? "none"}>
              <h2>{g.ws?.name ?? g.host ?? "In no project"}</h2>
              <table className="ov-table">
                <colgroup><col /><col /><col /><col /><col /><col /></colgroup>
                <thead className={i > 0 ? "is-hidden" : ""}>
                  <tr><th>Session</th><th>Agent</th><th>App</th><th>Runs on</th><th>Last active</th><th><span className="ov-unseen">Details</span></th></tr>
                </thead>
                <tbody>
                  {g.rows.map((r) => (
                    <tr key={r.key}>
                      <td>
                        <GlyphMark glyph={r.glyph} />
                        {r.agent?.id
                          ? <button type="button" className={r.state === "need" || r.state === "work" ? "is-strong" : ""} title={`Open: ${r.title}`} onClick={() => open(r.agent!.id)}>{r.title}</button>
                          : <span title={r.title}>{r.title}</span>}
                      </td>
                      <td>{g.ws && r.place ? <button type="button" title={r.place} onClick={() => onPlace(g.ws!.id, r.ideaId)}>{r.place}</button> : ""}</td>
                      <td>{r.kind}</td>
                      <td title={r.host}>{r.host}</td>
                      <td>{r.active}</td>
                      <td>{r.agent?.id && <IconButton icon="more" label={`Details of ${r.title}`} onClick={() => setOpened(r.key)} />}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
          ))}
          <div className="ov-session-extras">
            {snapshot.remoteInventory && (snapshot.remoteInventory.machines.length > 0 || snapshot.remoteInventory.hub.role === "standby") && (
              <details>
                <summary>Remote hosts</summary>
                <RemoteHosts inventory={snapshot.remoteInventory} workstreams={world.workstreams} now={now} />
              </details>
            )}
            {!noticeOpen && notices}
          </div>
        </div>
      </main>
      {openedAgent && <SessionSheet key={openedAgent.key} agent={openedAgent} world={world} machine={snapshot.localMachine} projects={snapshot.hubMailWorkstreams ? null : world.workstreams} flash={flash} onClose={() => setOpened(null)} />}
    </FrameView>
  );
}

function UsageRow({ usage, now }: { usage: ProviderUsage[]; now: number }) {
  if (usage.length === 0) return null;
  return (
    <section className="ov-usage" aria-label="Subscriptions">
      <div>{usage.map((u) => <Provider key={u.provider} usage={u} now={now} />)}</div>
      <p className="ov-quiet">The bar shows what you have used. The tick shows how much of the window has passed.</p>
    </section>
  );
}

function Provider({ usage, now }: { usage: ProviderUsage; now: number }) {
  const { bars, line } = usageOf(usage, now);
  return (
    <div className={usage.stale ? "is-stale" : ""}>
      <h2>{kindName({ kind: usage.provider })}{usage.plan && <span>{usage.plan.charAt(0).toUpperCase() + usage.plan.slice(1)} plan</span>}</h2>
      {usage.authError ? (
        <div className="ov-usage-auth"><GlyphMark glyph="need" /><p>{authLines([usage])[0]?.text}</p></div>
      ) : (
        <>
          {bars.map((b) => (
            <div key={b.name} className="ov-usage-bar">
              <div><span>{b.name}</span><span><strong>{Math.round(100 - b.used)}% left</strong> {b.resets}</span></div>
              <div role="img" aria-label={`${Math.round(b.used)}% used${b.passed === null ? "" : `, ${Math.round(b.passed)}% of the window passed`}`}>
                <i style={{ width: `${b.used}%` }} />
                {b.passed !== null && <b style={{ left: `${b.passed}%` }} />}
              </div>
            </div>
          ))}
          <p>{line}</p>
        </>
      )}
    </div>
  );
}
