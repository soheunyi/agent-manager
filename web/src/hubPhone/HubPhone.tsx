// A project on the phone, while the laptop is away: what was decided, what is only a thought, and a private
// conversation. Everything here is a copy to read. Nothing runs until the user sends a first message.

import { useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { Icon } from "../icons.tsx";
import { clock } from "../overview/model.ts";
import { HubText } from "./HubText.tsx";
import { isQuiet, jobLines, warnings, type Handover, type HubCopy, type HubProject, type Talk } from "./model.ts";
import type { Outbox } from "./outbox.ts";

const TABS = ["History", "Notes", "Conversation"] as const;
export type Tab = (typeof TABS)[number];
const day = (date: string): string => new Date(`${date}T12:00`).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });

export function HubPhone({ projects, now, outbox, startTab = "History" }: { projects: readonly HubProject[]; now: number; outbox: Outbox; startTab?: Tab }) {
  const [chosen, setChosen] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>(startTab);
  const id = useId();
  const project = projects.find((p) => p.id === chosen) ?? projects[0];
  if (!project) return <main className="ov hp"><p className="hp-empty">No project is shared with the Hub yet.</p></main>;
  const { copy, talk } = project;
  const warned = warnings(project, now);
  const move = (by: number) => {
    const next = TABS[(TABS.indexOf(tab) + by + TABS.length) % TABS.length]!;
    setTab(next);
    document.getElementById(`${id}-${next}`)?.focus();
  };
  return (
    <main className="ov hp">
      <header className="hp-head">
        <div className="hp-project">
          <h1>{project.name}</h1>
          {projects.length > 1 && <Icon name="swap" />}
          {projects.length > 1 && (
            <select aria-label="Project" value={project.id} onChange={(e) => setChosen(e.target.value)}>
              {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          )}
        </div>
        <dl className="hp-when">
          <div><dt>Complete copy from</dt><dd>{copy ? <time>{clock(copy.savedAt, now)}</time> : "None yet"}</dd></div>
          <div><dt>Laptop last seen</dt><dd>{project.laptopSeenAt === null ? "Not yet" : <time>{clock(project.laptopSeenAt, now)}</time>}</dd></div>
        </dl>
        {warned.length > 0 && <ul className="hp-warn" aria-label="About this copy">{warned.map((w) => <li key={w}>{w}</li>)}</ul>}
        <div className="ov-tabs" role="tablist" aria-label="Project parts" onKeyDown={(e) => {
          if (e.key === "ArrowRight") move(1);
          if (e.key === "ArrowLeft") move(-1);
        }}>
          {TABS.map((t) => (
            <button key={t} type="button" role="tab" id={`${id}-${t}`} aria-controls={`${id}-panel`} aria-selected={t === tab} tabIndex={t === tab ? 0 : -1} onClick={() => setTab(t)}>{t}</button>
          ))}
        </div>
      </header>
      <div key={`${project.id}-${tab}`} className="hp-panel" role="tabpanel" id={`${id}-panel`} aria-labelledby={`${id}-${tab}`}>
        {tab === "Conversation" ? <Conversation project={project} now={now} outbox={outbox} />
          : !copy ? <p className="hp-empty">This project shows here once the laptop has saved a complete copy.</p>
          : tab === "History" ? <History copy={copy} /> : <Notes copy={copy} />}
      </div>
      <span className="hp-sr" role="status">{talk.state === "returning" ? "Main is taking over" : ""}</span>
    </main>
  );
}

function History({ copy }: { copy: HubCopy }) {
  return (
    <div className="hp-scroll">
      <p className="hp-kind"><Icon name="record" /><span><strong>Confirmed.</strong> What was decided and found.</span></p>
      <section><h2>Now</h2><HubText source={copy.current} /></section>
      <section>
        <h2>Records</h2>
        {copy.records.length === 0 && <p className="ov-quiet">This copy has no records.</p>}
        {copy.records.map((r) => (
          <details key={r.name} className="hp-record">
            <summary>
              <span>{r.replaced ? <s>{r.title}</s> : r.title}</span>
              <small>{day(r.date)}{r.major && " · Major"}{r.replaced && " · Replaced by a later record"}</small>
            </summary>
            <HubText source={r.body} />
          </details>
        ))}
      </section>
    </div>
  );
}

function Notes({ copy }: { copy: HubCopy }) {
  return (
    <div className="hp-scroll">
      <p className="hp-kind"><Icon name="note" /><span><strong>Tentative.</strong> Your own thoughts, not decisions.</span></p>
      {copy.notes.length === 0 && <p className="ov-quiet">This copy has no Notes.</p>}
      <ul className="hp-notes" aria-label="Notes">{copy.notes.map((n) => <li key={n.id}><HubText source={n.text} /></li>)}</ul>
    </div>
  );
}

function Conversation({ project, now, outbox }: { project: HubProject; now: number; outbox: Outbox }) {
  const box = useSyncExternalStore(outbox.subscribe, () => outbox.of(project.id), () => outbox.of(project.id));
  const { talk, copy } = project;
  useEffect(() => void outbox.open(project.id), [outbox, project.id]);
  const messages = talk.state === "none" ? null : talk.messages;
  useEffect(() => {
    if (messages) outbox.arrived(project.id, messages.map((m) => m.id));
  }, [outbox, project.id, messages]);
  // A conversation opens at its end, and stays there as it grows.
  const page = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!messages) return;
    const toEnd = () => {
      if (!page.current) return;
      page.current.scrollTop = page.current.scrollHeight;
      // On a low screen the page scrolls, and not this part of it.
      page.current.scrollIntoView({ block: "end" });
    };
    toEnd();
    // The text can get longer once its font is there.
    if (document.fonts.status === "loading") void document.fonts.ready.then(toEnd);
  }, [messages?.length, talk.state]);
  const first = talk.state === "none";
  const closed = talk.state === "returning" ? "Sending is paused while Main takes over."
    : talk.state === "returned" ? "Main on the laptop answers from here on."
    : !copy ? "An assistant needs a complete copy of the project first." : null;
  const held = first && box.earlier !== undefined;
  const title = box.saved ? "Looking for an earlier message" : box.sending ? "Starting the assistant…" : box.unclear || held ? "The assistant may have started" : "Nothing is running";
  return (
    <>
      <div className="hp-scroll" ref={page}>
        {first && copy && <Before title={title} copy={copy} quiet={isQuiet(project, now)} now={now} />}
        {talk.state !== "none" && <p className="ov-since">Private to you · from the copy of {clock(talk.savedAt, now)}</p>}
        <ol className="hp-talk" aria-label="Messages">
          {messages?.map((m) => (
            <li key={m.id} className={m.from === "you" ? "is-you" : ""}>
              <header><strong>{m.from === "you" ? "You" : "Hub assistant"}</strong> <time>{clock(m.at, now)}</time></header>
              <HubText source={m.text} />
            </li>
          ))}
        </ol>
        {talk.state === "open" && talk.working && <p className="ov-quiet" role="status">The Hub assistant is working…</p>}
        {(talk.state === "returning" || talk.state === "returned") && <Return talk={talk} now={now} />}
      </div>
      <form className="hp-foot" onSubmit={(e) => {
        e.preventDefault();
        if (!closed) void outbox.submit(project.id, first);
      }}>
        {box.saved === "loading" && <p>Loading your draft…</p>}
        {box.saved === "failed" && <div className="hp-earlier" role="alert"><p>What was saved here could not be loaded. An earlier message may have arrived, so nothing can be sent yet.</p><button type="button" className="ov-btn" onClick={() => void outbox.open(project.id)}>Load again</button></div>}
        {box.earlier !== undefined && (
          <div className="hp-earlier">
            <p>It is not known whether this earlier message arrived:</p>
            <blockquote>{box.earlier}</blockquote>
            {!closed && <button type="button" className="ov-btn" disabled={box.sending} onClick={() => void outbox.retry(project.id)}>Try the earlier message again</button>}
            {!closed && held && <p>It cannot be delivered twice. Your new words wait until this is settled.</p>}
          </div>
        )}
        {box.note && <p className="hp-bad" role="alert">{box.note}</p>}
        {closed && <p>{closed}{box.draft && " Your unsent words are kept here to copy."}</p>}
        {(!closed || box.draft) && (
          <textarea rows={first ? 3 : 2} value={box.draft} readOnly={closed !== null || box.sending || box.saved !== undefined} onChange={(e) => outbox.write(project.id, e.target.value)}
            aria-label={first ? "First message" : "Message"} placeholder={first ? "What should the assistant do?" : "Write to the Hub assistant"} />
        )}
        {box.unsaved && box.draft && <p>This draft is not saved. A reload would lose it.</p>}
        {!closed && <button type="submit" className="ov-btn is-primary" disabled={box.sending || box.saved !== undefined || held || !box.draft.trim()}>{box.sending ? "Sending…" : first ? "Send and start assistant" : "Send"}</button>}
      </form>
    </>
  );
}

function Before({ title, copy, quiet, now }: { title: string; copy: HubCopy; quiet: boolean; now: number }) {
  return (
    <section className="hp-before">
      <h2>{title}</h2>
      <p>Your first message starts a temporary assistant on the Hub. Reading and writing a draft do not.</p>
      <ul>
        <li>It knows the copy of {clock(copy.savedAt, now)}{quiet && ", not what the laptop saved later"}.</li>
        <li>It can look at results, write scripts and submit jobs under this project’s rules. Starting it approves no computation.</li>
        <li>When the laptop is back, Main takes over by itself.</li>
      </ul>
    </section>
  );
}

function Return({ talk, now }: { talk: Extract<Talk, { state: "returning" | "returned" }>; now: number }) {
  const done = talk.state === "returned";
  return (
    <section className="hp-return">
      <h2>{done ? `Main took over: ${clock(talk.at, now)}` : "Main is about to take over"}</h2>
      <p>{done ? "This conversation stays here to read." : `The laptop is back. The assistant first finishes this: ${talk.step}`}</p>
      {jobLines(talk.handover.jobs).map((line) => <p key={line}>{line}</p>)}
      <details>
        <summary>{done ? "What Main got" : "What Main gets"}</summary>
        <Carried of={talk.handover} />
      </details>
      <p className="ov-quiet">Only findings that were checked go into History.</p>
    </section>
  );
}

const JOB = { running: "running", finished: "finished", unsure: "not known whether it was taken" } as const;
function Carried({ of }: { of: Handover }) {
  const rows: [string, ReactNode[]][] = [
    ["Task", [of.task]],
    ["Your approvals", of.approvals],
    ["Script", of.script ? [of.script] : []],
    ["Jobs", of.jobs.map((j) => `${j.id ?? "No number"}, ${j.name}: ${JOB[j.state]}`)],
    ["Evidence", of.evidence],
    ["Still open", of.issues],
  ];
  return <dl>{rows.map(([name, items]) => <div key={name}><dt>{name}</dt>{items.length === 0 ? <dd>None</dd> : items.map((item, i) => <dd key={i}>{item}</dd>)}</div>)}</dl>;
}
