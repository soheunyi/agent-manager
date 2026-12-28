// The list of records: what each one says, how much it matters, and when it was written.

import type { AtlasRecord } from "../../../shared/projectAtlas.ts";
import { ToolButton } from "../overview/controls.tsx";
import { atLevel, countLevels, dayOf, LEVELS, type Level } from "./notes.ts";

const NAME: Record<Level, string> = { major: "Major", standard: "Standard", minor: "Minor" };

/** The shape says the same as the word, so the colour is never needed to tell the levels apart. */
export function LevelMark({ level }: { level: Level }) {
  return (
    <svg className={`rs-mark is-${level}`} aria-hidden="true" width="12" height="12" viewBox="0 0 12 12">
      {level === "major" ? <rect x="2.2" y="2.2" width="7.6" height="7.6" rx="1" transform="rotate(45 6 6)" /> : <circle cx="6" cy="6" r={level === "minor" ? 3.4 : 3.6} />}
    </svg>
  );
}

export function Significance({ of }: { of: AtlasRecord }) {
  // An older record has no label, and the page does not make one up.
  if (!of.significance) return <span className="rs-level">Not set</span>;
  return <span className={`rs-level is-${of.significance}`}><LevelMark level={of.significance} />{NAME[of.significance]}</span>;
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
          {LEVELS.map((l) => <ToolButton key={l} pressed={level === l} onClick={() => onLevel(l)}><LevelMark level={l} />{NAME[l]} <small>{counts[l]}</small></ToolButton>)}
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
