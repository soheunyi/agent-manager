// The sidebar of a global section: one list of views, then the filters.

import type { Glyph } from "./model.ts";
import { GlyphMark } from "./controls.tsx";

export interface SideRow {
  key: string;
  label: string;
  count?: number;
  glyph?: Glyph | null;
  current: boolean;
  onSelect: () => void;
}

export function SectionSide({ title, groups, note }: { title: string; groups: { title?: string; rows: SideRow[] }[]; note?: string | null }) {
  return (
    <aside className="ov-side ov-section-side" aria-label={title}>
      <h1>{title}</h1>
      <div className="ov-side-scroll">
        {groups.filter((g) => g.rows.length > 0).map((g, i) => (
          <nav key={g.title ?? i} aria-label={g.title ?? title}>
            {g.title && <div className="ov-side-title"><h2>{g.title}</h2></div>}
            {g.rows.map((r) => (
              <button key={r.key} type="button" className="ov-row" aria-current={r.current ? "page" : undefined} onClick={r.onSelect}>
                <span>{r.label}</span>
                {r.count ? <span className="ov-row-count">{r.count}</span> : null}
                {r.glyph !== undefined && <span className="ov-row-mark"><GlyphMark glyph={r.glyph} /></span>}
              </button>
            ))}
          </nav>
        ))}
      </div>
      {note && <p className="ov-side-note">{note}</p>}
    </aside>
  );
}
