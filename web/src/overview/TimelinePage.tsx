// When agents worked, waited for the user or found something: one row for Main and for each Idea.

import { useMemo, useState } from "react";
import { useStored } from "../useStored.ts";
import { useTimeline, WINDOWS } from "../useTimeline.ts";
import { GlyphMark, PickMenu, ToolButton, ToolGroup } from "./controls.tsx";
import { FrameView, SideToggle } from "./Frame.tsx";
import { clock, duration } from "./model.ts";
import { spanText, ticksOf, timelineGroups, type Track } from "./sessions.ts";
import type { SectionProps } from "./SessionsPage.tsx";

const LABEL: Record<number, string> = { 1: "1 hour", 6: "6 hours", 24: "24 hours", 168: "7 days" };
const isWindow = (v: unknown): v is number => (WINDOWS as readonly unknown[]).includes(v);
const MEANING: Record<string, string> = { working: "Working", blocked: "Waiting for you", active: "Desktop chat in use" };

export function TimelinePage({ frame, rail, banner, snapshot, world, onPlace, onBack }: SectionProps & {
  /** To All sessions, whose list leads here. */
  onBack: () => void;
}) {
  const [hours, setHours] = useStored<number>("am-overview-timeline-hours", 6, isWindow);
  const [only, setOnly] = useState<string | null>(null);
  const { data, error } = useTimeline(hours);
  // The answer for the last window stays on screen until the next one arrives, so the axis follows the data.
  const span = data ? data.until - data.since : 0;
  const groups = useMemo(() => (data ? timelineGroups(data, world, snapshot.rootFindings ?? {}, only) : []), [data, world, snapshot.rootFindings, only]);
  const ticks = data ? ticksOf(data.since, data.until, span / 3_600_000) : [];
  const at = (t: number) => (data ? ((t - data.since) / span) * 100 : 0);
  const now = world.now;
  return (
    <FrameView frame={frame} rail={rail} side={null}>
      <main className="ov-main ov-timeline">
        {banner}
        <header className="ov-bar">
          {frame.narrow && <SideToggle frame={frame} />}
          <ToolGroup><ToolButton icon="back" onClick={onBack}>All sessions</ToolButton></ToolGroup>
          <h1>Timeline</h1>
          <PickMenu label="Project" value={only} onPick={setOnly}
            options={[{ id: null as string | null, label: "All projects" }, ...world.workstreams.map((w) => ({ id: w.id, label: w.name }))]} />
          <div className="ov-segments" role="group" aria-label="How far back">
            {WINDOWS.map((h) => <button key={h} type="button" aria-pressed={hours === h} onClick={() => setHours(h)}>{LABEL[h]}</button>)}
          </div>
        </header>
        {error && <p className="ov-error" role="alert">The timeline could not be read: {error}</p>}
        {!data && !error && <p className="ov-quiet ov-loading">Loading…</p>}
        {data && (
          <div className="ov-tl">
            <div className="ov-tl-axis" aria-hidden="true">
              <div>
                {ticks.filter((t) => at(t.at) < 90).map((t) => <span key={t.at} style={{ left: `${at(t.at)}%` }}>{t.label}</span>)}
                <span className="is-now">Now</span>
              </div>
              <span>Worked</span>
            </div>
            {groups.map((g) => (
              <section key={g.ws?.id ?? "none"}>
                <div className="ov-tl-lines" aria-hidden="true">{ticks.map((t) => <i key={t.at} style={{ left: `${at(t.at)}%` }} />)}</div>
                <h2>{g.ws?.name ?? "In no project"}</h2>
                {g.tracks.map((t) => <TrackRow key={t.key} track={t} at={at} now={now} onOpen={g.ws ? () => onPlace(g.ws!.id, t.ideaId) : null} />)}
              </section>
            ))}
            {groups.length === 0 && <p className="ov-quiet">Nothing was recorded in this time.</p>}
            <ul className="ov-tl-legend">
              <li><i className="is-working" />Agent working</li>
              <li><i className="is-blocked" />Waiting for you</li>
              <li><i className="is-finding" />Latest finding</li>
              <li><i className="is-active" />Desktop chat in use, which does not always report when it is working</li>
            </ul>
            <p className="ov-quiet">Times are recorded only while Project Atlas runs.</p>
          </div>
        )}
      </main>
    </FrameView>
  );
}

function TrackRow({ track, at, now, onOpen }: { track: Track; at: (t: number) => number; now: number; onOpen: (() => void) | null }) {
  return (
    <div className="ov-tl-row">
      <div className="ov-tl-name">
        <GlyphMark glyph={track.glyph} />
        {onOpen ? <button type="button" title={track.name} onClick={onOpen}>{track.name}</button> : <span title={track.name}>{track.name}</span>}
        <small>{track.kinds}</small>
      </div>
      <div className="ov-tl-track">
        {track.bars.map((s) => (
          <i key={s.from} className={`is-${s.status}`} role="img" aria-label={`${MEANING[s.status]}, ${spanText(s, now)}`} title={`${MEANING[s.status]}\n${spanText(s, now)}`}
            style={{ left: `${at(s.from)}%`, width: `max(2px, ${at(s.to) - at(s.from)}%)` }} />
        ))}
        {track.findings.map((f) => (
          <span key={f.at} className="ov-tl-finding" tabIndex={0} aria-label={`Finding, ${clock(f.at, now)}: ${f.text}`} style={{ left: `${at(f.at)}%` }}>
            <i className="is-finding" />
            <span className={at(f.at) > 60 ? "is-left" : ""}><small>Finding, {clock(f.at, now)}</small>{f.text}</span>
          </span>
        ))}
      </div>
      <div className="ov-tl-worked">{track.worked > 0 ? duration(track.worked) : ""}</div>
    </div>
  );
}
