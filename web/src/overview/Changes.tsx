// What came in since the last look. The newest finding is the headline of the page.

import { useState } from "react";
import { clock, type Change, type Changes as ChangeSet } from "./model.ts";

const SHOWN = 5;
/** A longer finding is set smaller, so that the headline keeps to a few lines. */
const HEADLINE_CHARS = 160;

export function ChangeList({ changes, rootName, now, onSelect }: {
  changes: ChangeSet;
  rootName: string;
  now: number;
  onSelect: (ideaId: string | null) => void;
}) {
  const [all, setAll] = useState(false);
  const [lead, ...rest] = changes.rows;
  if (!lead) return <p className="ov-lead is-empty">No findings yet. The first result an agent records will stand here.</p>;
  const source = (c: Change) => (
    <button type="button" className="ov-source" onClick={() => onSelect(c.idea?.id ?? null)}>
      <span>{c.idea?.name ?? rootName}</span>
      <time dateTime={new Date(c.at).toISOString()}>{clock(c.at, now)}</time>
    </button>
  );
  const shown = all ? rest : rest.slice(0, SHOWN - 1);
  return (
    <div className="ov-changes">
      <p className={`ov-lead ${lead.text.length > HEADLINE_CHARS ? "is-long" : ""}`} title={lead.text}>{lead.text}</p>
      {source(lead)}
      {shown.length > 0 && (
        <ul>
          {shown.map((c) => (
            <li key={c.id}>
              <p title={c.text}>{c.text}</p>
              {source(c)}
            </li>
          ))}
        </ul>
      )}
      {rest.length > shown.length && (
        <button type="button" className="ov-link" onClick={() => setAll(true)}>Show {rest.length - shown.length} more</button>
      )}
    </div>
  );
}
