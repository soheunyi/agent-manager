// The top of a project on the phone: its name, how old its copy is, and its parts.

import { Icon } from "../icons.tsx";
import { clock } from "../overview/model.ts";

export function PhoneHead<T extends string>({ id, projects, chosen, onChoose, times, warnings, tabs, tab, onTab, now }: {
  /** Names the tabs, and the panel `${id}-panel` of the page. */
  id: string;
  projects: readonly { id: string; name: string }[];
  chosen: string;
  onChoose: (id: string) => void;
  times: readonly { name: string; at: number | null; none: string }[];
  /** About this copy. */
  warnings: readonly string[];
  tabs: readonly T[];
  tab: T;
  onTab: (tab: T) => void;
  now: number;
}) {
  const move = (by: number) => {
    const next = tabs[(tabs.indexOf(tab) + by + tabs.length) % tabs.length]!;
    onTab(next);
    document.getElementById(`${id}-${next}`)?.focus();
  };
  return (
    <header className="hp-head">
      <div className="hp-project">
        <h1>{projects.find((p) => p.id === chosen)?.name}</h1>
        {projects.length > 1 && <Icon name="swap" />}
        {projects.length > 1 && (
          <select aria-label="Project" value={chosen} onChange={(e) => onChoose(e.target.value)}>
            {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        )}
      </div>
      <dl className="hp-when">
        {times.map((t) => <div key={t.name}><dt>{t.name}</dt><dd>{t.at === null ? t.none : <time>{clock(t.at, now)}</time>}</dd></div>)}
      </dl>
      {warnings.length > 0 && <ul className="hp-warn" aria-label="About this copy">{warnings.map((w) => <li key={w}>{w}</li>)}</ul>}
      <div className="ov-tabs" role="tablist" aria-label="Project parts" onKeyDown={(e) => {
        if (e.key === "ArrowRight") move(1);
        if (e.key === "ArrowLeft") move(-1);
      }}>
        {tabs.map((t) => (
          <button key={t} type="button" role="tab" id={`${id}-${t}`} aria-controls={`${id}-panel`} aria-selected={t === tab} tabIndex={t === tab ? 0 : -1} onClick={() => onTab(t)}>{t}</button>
        ))}
      </div>
    </header>
  );
}
