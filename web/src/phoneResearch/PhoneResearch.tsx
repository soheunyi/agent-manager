// CURRENT, History and Notes of a project on the phone. Everything here is a copy to read, and nothing can be changed
// or started. The look comes from the phone view of the Hub.

import { useEffect, useId, useState, useSyncExternalStore, type ReactNode } from "react";
import { CURRENT, type PhoneCopy, type PhoneRecord, type PhoneSync } from "../../../shared/phoneResearch.ts";
import { PhoneHead } from "../hubPhone/PhoneHead.tsx";
import { phoneText } from "../hubPhone/phoneText.tsx";
import { Icon } from "../icons.tsx";
import { PushButton, ToolButton } from "../overview/controls.tsx";
import { clock } from "../overview/model.ts";
import { plainText } from "../overview/prose.ts";
import { atLevel, countLevels, dayOf, LEVELS, type Level } from "../research/notes.ts";
import { LevelMark, LEVEL_NAME } from "../research/Level.tsx";
import { LazyFormula } from "./LazyFormula.tsx";
import { ROOT, type Reader, type ReaderState } from "./reader.ts";

const Text = phoneText(LazyFormula);
const TABS = ["History", "Notes"] as const;
type Tab = (typeof TABS)[number];
const STALE: Record<NonNullable<PhoneSync["stale"]>["reason"], string> = {
  away: "No recent word from the laptop. Its later changes may be missing here.",
  incomplete: "A newer copy did not arrive whole. You see the last complete one.",
  off: "The laptop does not send this project any more. You see its last copy.",
};

/** A time inside a sentence. */
const when = (at: number, now: number): string => clock(at, now).replace("Yesterday", "yesterday");

export function PhoneResearch({ reader, now, startTab = "History" }: { reader: Reader; now: number; startTab?: Tab }) {
  const state = useSyncExternalStore(reader.subscribe, reader.get, reader.get);
  const [tab, setTab] = useState<Tab>(startTab);
  const id = useId();
  const { phase, chosen, view } = state;
  if (phase === "ended") {
    return (
      <Alone title={state.why === "sign-in" ? "Sign in again" : "No access"}>
        <p role="alert">{state.why === "sign-in" ? "Your sign-in does not count any more." : "This phone cannot read this research now."} The texts were removed from this page.</p>
        <a className="ov-btn is-primary" href={ROOT}>Open the page again</a>
      </Alone>
    );
  }
  if (phase === "loading") return <Alone title="Research"><p role="status">Loading…</p></Alone>;
  if (phase === "failed") return <Alone title="Research"><p role="alert">The Hub does not answer now.</p><PushButton primary onClick={() => void reader.start()}>Try again</PushButton></Alone>;
  if (chosen === null) return <Alone title="Research"><p>There is no project for this phone.</p></Alone>;

  const copy = view?.overview.copy, sync = view?.overview.sync;
  const names = state.projects.map((p, i) => ({ id: p, name: state.names[p] || `Project ${i + 1}` }));
  const warnings: string[] = [];
  if (sync?.stale) warnings.push(`${STALE[sync.stale.reason]} Since ${when(sync.stale.since, now)}.`);
  if (copy && copy.omitted > 0) warnings.push(copy.omitted === 1 ? "The laptop left 1 file out of this copy." : `The laptop left ${copy.omitted} files out of this copy.`);
  return (
    <main className="ov hp pr">
      <PhoneHead id={id} projects={names} chosen={chosen} onChoose={(p) => void reader.choose(p)} warnings={warnings} tabs={TABS} tab={tab} onTab={setTab} now={now} times={copy && sync ? [
        { name: "Copy from", at: copy.copiedAt, none: "" },
        { name: "Laptop last seen", at: sync.laptopSeenAt, none: "Not yet" },
      ] : []} />
      <div className="pr-news" role="status">
        {copy && state.newer && <div><p>A newer copy is here. You still see the one from {when(copy.copiedAt, now)}.</p><PushButton primary disabled={state.busy} onClick={() => void reader.refresh()}>{state.busy ? "Loading…" : "Show the newer copy"}</PushButton></div>}
        {copy && state.away && <div><p>The Hub does not answer now. What was loaded before stays here.</p>{!state.newer && <PushButton onClick={() => void reader.check()}>Try again</PushButton>}</div>}
      </div>
      <div className="hp-panel" role="tabpanel" id={`${id}-panel`} aria-labelledby={`${id}-${tab}`}>
        {copy
          // What is open stays open in a newer copy, and another project starts closed.
          ? <Parts key={chosen} tab={tab} copy={copy} state={state} reader={reader} now={now} />
          : <Blank why={state.blank} reader={reader} />}
      </div>
    </main>
  );
}

function Alone({ title, children }: { title: string; children: ReactNode }) {
  return <main className="ov hp pr"><div className="pr-alone"><h1>{title}</h1>{children}</div></main>;
}

function Blank({ why, reader }: { why: ReaderState["blank"]; reader: Reader }) {
  if (why === "none") return <div className="hp-empty"><p>There is no complete copy of this project on the Hub yet.</p><PushButton onClick={() => void reader.refresh()}>Look again</PushButton></div>;
  if (why === "failed") return <div className="hp-empty"><p role="alert">The Hub does not answer now.</p><PushButton onClick={() => void reader.refresh()}>Try again</PushButton></div>;
  if (why === "unreadable") return <div className="hp-empty"><p role="alert">This page cannot read the copy on the Hub.</p><PushButton onClick={() => void reader.refresh()}>Try again</PushButton></div>;
  return <p className="hp-empty" role="status">Loading…</p>;
}

interface Shared {
  copy: PhoneCopy;
  state: ReaderState;
  reader: Reader;
  now: number;
}

function Parts({ tab, ...shared }: Shared & { tab: Tab }) {
  const [opened, setOpened] = useState<ReadonlySet<string>>(new Set());
  const [level, setLevel] = useState<Level | null>(null);
  const turn = (id: string, open: boolean) => setOpened((was) => {
    if (was.has(id) === open) return was;
    const next = new Set(was);
    if (open) next.add(id);
    else next.delete(id);
    return next;
  });
  const fold = (id: string, head: ReactNode) => (
    <details key={id} className="hp-record" open={opened.has(id)} onToggle={(e) => turn(id, e.currentTarget.open)}>
      <summary>{head}</summary>
      {opened.has(id) && <Body id={id} {...shared} />}
    </details>
  );
  return tab === "History"
    ? <History key="history" {...shared} level={level} onLevel={setLevel} fold={fold} />
    : <Notes key="notes" copy={shared.copy} fold={fold} />;
}

function History({ level, onLevel, fold, ...shared }: Shared & { level: Level | null; onLevel: (level: Level | null) => void; fold: (id: string, head: ReactNode) => ReactNode }) {
  const { copy, now } = shared;
  const counts = countLevels(copy.records);
  const shown = copy.records.filter((r) => level === null || atLevel(r) === level);
  return (
    <div className="hp-scroll">
      <p className="hp-kind"><Icon name="record" /><span><strong>Confirmed.</strong> What was decided and found.</span></p>
      <section><h2>Now</h2>{copy.current ? <Body id={CURRENT} {...shared} /> : <p className="ov-quiet">This copy has no summary of the current state.</p>}</section>
      <section>
        <h2>Records</h2>
        {copy.records.length === 0 && <p className="ov-quiet">This copy has no records.</p>}
        {(copy.records.length > 1 || level !== null) && (
          <div role="group" className="ov-group rs-levels" aria-label="Significance">
            <ToolButton pressed={level === null} onClick={() => onLevel(null)}>All</ToolButton>
            {LEVELS.map((l) => <ToolButton key={l} pressed={level === l} onClick={() => onLevel(l)}><LevelMark level={l} />{LEVEL_NAME[l]} <small>{counts[l]}</small></ToolButton>)}
          </div>
        )}
        {copy.records.length > 0 && shown.length === 0 && <p className="ov-quiet" role="status">No record has this significance.</p>}
        {shown.map((r) => fold(r.id, <RecordHead of={r} now={now} />))}
      </section>
    </div>
  );
}

function RecordHead({ of, now }: { of: PhoneRecord; now: number }) {
  const title = plainText(of.title) || "Untitled record";
  return (
    <>
      <span>{of.superseded ? <s>{title}</s> : title}</span>
      <small>
        {dayOf(of.date, now)} · {of.significance ? <span className={`rs-level is-${of.significance}`}><LevelMark level={of.significance} />{LEVEL_NAME[of.significance]}</span> : "Significance not set"}
        {of.superseded && " · Superseded"}
      </small>
    </>
  );
}

function Notes({ copy, fold }: { copy: PhoneCopy; fold: (id: string, head: ReactNode) => ReactNode }) {
  return (
    <div className="hp-scroll">
      <p className="hp-kind"><Icon name="note" /><span><strong>Tentative.</strong> Your own thoughts, not decisions.</span></p>
      {copy.notes.length === 0 && <p className="ov-quiet">This copy has no Notes.</p>}
      <ul className="hp-notes" aria-label="Notes">{copy.notes.map((n) => <li key={n.id}>{fold(n.id, <span>{plainText(n.title) || "Untitled note"}</span>)}</li>)}</ul>
    </div>
  );
}

/** One text. It loads when it comes on the screen, and again when a newer copy takes the place of the old one. */
function Body({ id, state, reader }: Shared & { id: string }) {
  const item = state.items[id];
  const wanted = item === undefined;
  useEffect(() => {
    if (wanted) void reader.open(id);
  }, [wanted, id, reader]);
  if (item?.state === "ready") return item.text.trim() ? <Text source={item.text} /> : <p className="ov-quiet">This text is empty.</p>;
  if (item?.state === "waiting") return <p className="ov-quiet">This text was not loaded before the newer copy came. Show the newer copy to read it.</p>;
  if (item?.state === "missing") return <p className="ov-quiet">This text is not in the copy.</p>;
  if (item?.state === "failed") return <div className="pr-again"><p role="alert">This text could not be loaded.</p><PushButton onClick={() => void reader.open(id)}>Try again</PushButton></div>;
  return <p className="ov-quiet" role="status">Loading…</p>;
}
