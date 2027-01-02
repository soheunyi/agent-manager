// The list of records: what each one says, how much it matters, and when it was written.

import type { AtlasRecord } from "../../../shared/projectAtlas.ts";
import { ToolButton } from "../overview/controls.tsx";
import { LEVEL_NAME, LevelMark } from "./Level.tsx";
import { atLevel, countLevels, dayOf, LEVELS, type Level } from "./notes.ts";

export function Significance({ of }: { of: AtlasRecord }) {
  // An older record has no label, and the page does not make one up.
  if (!of.significance) return <span className="rs-level">Not set</span>;
  return <span className={`rs-level is-${of.significance}`}><LevelMark level={of.significance} />{LEVEL_NAME[of.significance]}</span>;
}

export function RecordTable({ records, now, onOpen }: { records: readonly AtlasRecord[]; now: number; onOpen: (record: AtlasRecord) => void }) {
  return (
    <table className="rs-records">
      <thead><tr><th scope="col">Title</th><th scope="col">Significance</th><th scope="col">Date</th></tr></thead>
      <tbody>
        {records.map((r) => (
          // A click on the button in it arrives here too, also from the keyboard.
          <tr key={r.name} className={r.superseded ? "is-old" : undefined} onClick={() => onOpen(r)}>
            <td><button type="button">{r.superseded ? <><s>{r.title}</s> <small>Superseded</small></> : r.title}</button></td>
            <td><Significance of={r} /></td>
            <td>{dayOf(r.date, now)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** `found` is what the search leaves. The numbers stand for that, whatever level is chosen. */
export function RecordList({ all, found, level, onLevel, now, onOpen }: {
  all: readonly AtlasRecord[];
  found: readonly AtlasRecord[];
  level: Level | null;
  onLevel: (level: Level | null) => void;
  now: number;
  onOpen: (record: AtlasRecord) => void;
}) {
  const counts = countLevels(found);
  const shown = found.filter((r) => level === null || atLevel(r) === level);
  return (
    <section>
      <h3>Records</h3>
      {(all.length > 1 || level !== null) && (
        <div role="group" className="ov-group rs-levels" aria-label="Significance">
          <ToolButton pressed={level === null} onClick={() => onLevel(null)}>All</ToolButton>
          {LEVELS.map((l) => <ToolButton key={l} pressed={level === l} onClick={() => onLevel(l)}><LevelMark level={l} />{LEVEL_NAME[l]} <small>{counts[l]}</small></ToolButton>)}
        </div>
      )}
      {shown.length > 0 ? <RecordTable records={shown} now={now} onOpen={onOpen} /> : (
        <p className="ov-quiet" role="status">
          {found.length > 0 && !all.some((r) => r.significance) ? "These older records have no significance label. Find them under All or Standard." : "No record matches."}
        </p>
      )}
    </section>
  );
}
