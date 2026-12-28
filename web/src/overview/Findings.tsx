import { useEffect, useState } from "react";
import type { FindingView, IdeaView } from "../../../shared/types.ts";
import { ideaFindings } from "../api.ts";
import { clock } from "./model.ts";
import { Prose } from "./Prose.tsx";

/** All results recorded on one Idea, newest first. Null while they load. */
export function useFindings(idea: IdeaView): { rows: FindingView[] | null; failed: boolean } {
  const [state, setState] = useState<{ rows: FindingView[] | null; failed: boolean }>({ rows: null, failed: false });
  useEffect(() => {
    let live = true;
    ideaFindings(idea.id).then(
      (rows) => live && setState({ rows: [...rows].sort((a, b) => b.at - a.at), failed: false }),
      () => live && setState((prev) => ({ rows: prev.rows, failed: true })),
    );
    return () => {
      live = false;
    };
  }, [idea.id, idea.latestFinding?.at]);
  return state;
}

export function Findings({ rows, failed, nameOf, now }: { rows: FindingView[] | null; failed: boolean; nameOf: (by: string) => string; now: number }) {
  if (failed && !rows) return <p className="ov-quiet">Findings could not be loaded.</p>;
  if (!rows) return <p className="ov-quiet">Loading…</p>;
  if (rows.length === 0) return <p className="ov-quiet">No findings yet. The first result an agent records will stand here.</p>;
  return (
    <ul className="ov-findings">
      {rows.map((f) => (
        <li key={`${f.at}:${f.text.slice(0, 40)}`}>
          <Prose source={f.text} by={f.by} />
          <p className="ov-quiet">{nameOf(f.by)}, {clock(f.at, now)}</p>
        </li>
      ))}
    </ul>
  );
}
