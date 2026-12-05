import { useEffect, useMemo, useState } from "react";
import type { AgentView, BoardSeatView, IdeaView, Role, WorkstreamView } from "../../shared/types.ts";
import { subtreeAgents, type TreeNode } from "../../shared/tree.ts";
import { placeIndex } from "../../shared/places.ts";
import { advisorPlaceText, advisorPlaceTitle } from "./advisoryBoardModel.ts";
import { BUSY, busyMs, segments, type Segment, type TimelineResponse } from "../../shared/timeline.ts";
import { readTimeline } from "./api.ts";

/** Window choices in hours. */
const WINDOWS_EMPTY_SEATS: BoardSeatView[] = [];
export const WINDOWS = [1, 6, 24, 168] as const;
const REFRESH_MS = 30_000;

const ROLE_SHORT: Record<Role, string> = {
  "user-interface": "UI",
  orchestrator: "orchestrator",
  executor: "executor",
  reviewer: "reviewer",
  unassigned: "unassigned",
};

/** Tick spacing for a window, in ms. */
function tickStep(hours: number): number {
  if (hours <= 1) return 10 * 60_000;
  if (hours <= 6) return 3600_000;
  if (hours <= 24) return 3 * 3600_000;
  return 24 * 3600_000;
}

function clock(ms: number, hours: number): string {
  const d = new Date(ms);
  if (hours > 24) return d.toLocaleDateString(undefined, { weekday: "short", day: "numeric" });
  return d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
}

function duration(ms: number): string {
  const m = Math.round(ms / 60_000);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
}

interface Row {
  agent: AgentView;
  depth: number;
  segs: Segment[];
}

/** Depth-first rows of a tree, keeping only agents that have something to draw. */
function rowsOf(node: TreeNode, depth: number, segsOf: (a: AgentView) => Segment[]): Row[] {
  const segs = segsOf(node.agent);
  const own = segs.length > 0 ? [{ agent: node.agent, depth, segs }] : [];
  return [...own, ...node.children.flatMap((c) => rowsOf(c, depth + 1, segsOf))];
}

function useTimeline(hours: number): { data: TimelineResponse | null; error: string | null } {
  const [data, setData] = useState<TimelineResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    const load = () =>
      readTimeline(hours)
        .then((d) => {
          if (!live) return;
          setData(d);
          setError(null);
        })
        .catch((err: unknown) => live && setError(err instanceof Error ? err.message : String(err)));
    void load();
    const t = setInterval(load, REFRESH_MS);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [hours]);
  return { data, error };
}

/** Groups rows by named workstream, like the tree; agents in no workstream go to "Not linked". */
export function Timeline({
  agents,
  hours,
  workstreams,
  ideas = [],
  boardSeats = WINDOWS_EMPTY_SEATS,
}: {
  agents: AgentView[];
  hours: number;
  workstreams: WorkstreamView[];
  ideas?: IdeaView[];
  boardSeats?: BoardSeatView[];
}) {
  const { data, error } = useTimeline(hours);

  const view = useMemo(() => {
    if (!data) return null;
    const { since, until } = data;
    const cache = new Map<string, Segment[]>();
    const segsOf = (a: AgentView): Segment[] => {
      let s = cache.get(a.key);
      if (!s) {
        s = segments(data.events[a.id] ?? [], since, until);
        cache.set(a.key, s);
      }
      return s;
    };
    // Flat groups by workstream membership (4.15); "Not linked" last. Only agents with something to draw.
    const idx = placeIndex(agents, workstreams, ideas, boardSeats);
    const flat = (list: AgentView[]): TreeNode[] => list.filter((a) => segsOf(a).length > 0).map((agent) => ({ agent, children: [] }));
    const trees: { ws: WorkstreamView | null; roots: TreeNode[] }[] = [
      ...workstreams.map((ws) => ({ ws, roots: flat(idx.members(ws.id)) })),
      { ws: null, roots: flat(agents.filter((a) => idx.of(a).kind === "unlinked")) },
    ].filter((g) => g.roots.length > 0);
    return { since, until, segsOf, trees, idx };
  }, [data, agents, workstreams, ideas, boardSeats]);

  if (error) return <p className="notice">Timeline unavailable: {error}</p>;
  if (!view) return <p className="empty">Loading timeline.</p>;
  const { since, until, segsOf, trees, idx } = view;
  const span = until - since;
  const pct = (t: number) => `${((t - since) / span) * 100}%`;
  const step = tickStep(hours);
  const ticks: number[] = [];
  for (let t = Math.ceil(since / step) * step; t < until; t += step) ticks.push(t);

  const axis = (
    <div className="tl-axis" aria-hidden="true">
      {ticks.map((t) => (
        <span key={t} style={{ left: pct(t) }}>
          {clock(t, hours)}
        </span>
      ))}
    </div>
  );

  return (
    <>
      {trees.map((g) => {
        const rows = g.roots.flatMap((r) => rowsOf(r, 0, segsOf));
        if (rows.length === 0) return null;
        return (
          <section key={g.ws?.id ?? "not-linked"} className={`project timeline ${g.ws ? "" : "rest"}`}>
            <h2>{g.ws ? g.ws.name : "Not linked"}</h2>
            <div className="tl-row tl-head">
              <span />
              {axis}
            </div>
            {rows.map(({ agent: a, depth, segs }) => {
              const place = idx.of(a);
              const badge =
                place.kind === "advisor"
                  ? {
                      cls: "role r-advisor",
                      text: advisorPlaceText(place.seatLabel, place.seatName),
                      title: advisorPlaceTitle(place.seatLabel, place.seatName, place.ws.name),
                    }
                  : { cls: `role r-${a.role}`, text: ROLE_SHORT[a.role], title: undefined };
              return (
                <div key={a.key} className="tl-row" title={`${a.title}\nbusy ${duration(busyMs(segs))} in this window`}>
                  <span className="tl-label" style={{ paddingLeft: 14 + depth * 14 }}>
                    <span className="tl-title">{a.title}</span>
                    <span className={badge.cls} title={badge.title}>
                      {badge.text}
                    </span>
                    <span className="kind">{a.kind}</span>
                  </span>
                  <span className="tl-track">
                    {ticks.map((tk) => (
                      <span key={tk} className="tl-grid" style={{ left: pct(tk) }} />
                    ))}
                    {segs.map((s) => (
                      <span
                        key={s.from}
                        className={`seg s-${s.status} ${BUSY.has(s.status) ? "busy" : "rest"}`}
                        style={{ left: pct(s.from), width: `max(2px, ${((s.to - s.from) / span) * 100}%)` }}
                        title={`${s.status} ${clock(s.from, 1)}–${clock(s.to, 1)} (${duration(s.to - s.from)})`}
                      />
                    ))}
                  </span>
                </div>
              );
            })}
          </section>
        );
      })}
      {trees.length === 0 && <p className="empty">No recorded activity in this window.</p>}
      <p className="tl-legend">
        <span className="seg-key s-working busy" /> working <span className="seg-key s-blocked busy" /> needs input{" "}
        <span className="seg-key s-active busy" /> app active <span className="seg-key s-idle rest" /> idle or done. Recorded only
        while the manager runs.
      </p>
    </>
  );
}
