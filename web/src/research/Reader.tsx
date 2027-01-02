// A record or a source, read in the column of the map, so the conversation beside it stays as it was.

import { Fragment, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { AtlasRecord, AtlasSource } from "../../../shared/projectAtlas.ts";
import { openAtlasSource, openFile, readAtlasSource } from "../api.ts";
import { ToolButton, ToolGroup } from "../overview/controls.tsx";
import { clock } from "../overview/model.ts";
import { FileReader, OpensFiles, Prose } from "../overview/Prose.tsx";
import { canRead, dayOf, HISTORY, insideProject, noteName, recordAt, relatedTo, tableOf, type Level } from "./notes.ts";
import { RecordList, RecordTable, Significance } from "./Records.tsx";
import type { Ref, Research, ResearchStore } from "./store.ts";

const keyOf = (r: Ref): string => JSON.stringify(r);
/** With fewer entries than this the eye is faster than a search. */
const SEARCH_FROM = 9;
const ROWS_SHOWN = 200;

/** The title stands above the text already. */
const bodyOf = (r: AtlasRecord): string => r.body.replace(/^\s*#\s+.+\n?/, "");
const nameOf = (path: string): string => path.split("/").at(-1)!;
/** Only a history that was read can say that a record is gone. */
const missing = (research: Research, name: string): string =>
  research.historyAway !== null ? "This record cannot be read here."
    : research.skipped.includes(name) ? "This record could not be read."
    : "This record is not in the project history any more.";

/** Where a file link leads when the page can show it. `folder` is where the text with the link stands. */
export function refFor(research: Research, folder: string, written: string): Ref | null {
  if (research.state !== "ready" || !research.root) return null;
  const path = insideProject(research.root, folder, written);
  // A shared history can lie outside the project. The server knows its folder, so a record's links go there as written.
  const record = recordAt(research.records, path ?? written);
  if (record && (path === null ? !written.includes("/") : path === `${HISTORY}/${nameOf(path)}`)) return { kind: "record", name: record.name };
  return path !== null && canRead(path) ? { kind: "source", path } : null;
}

/**
 * Where a link leads that is written in the project itself: in a note, a record or a source. A path without a root
 * means something only here, so also a file that has to be opened in its own app goes through the reader.
 */
export function refWithin(research: Research, folder: string, written: string, inRecord = false): Ref | null {
  const ref = refFor(research, folder, written);
  if (ref?.kind === "record" || /^[/~]/.test(written) || !research.root) return ref;
  // The server knows where the history really is.
  if (inRecord) return { kind: "source", path: written, from: "record" };
  const path = insideProject(research.root, folder, written);
  return path === null ? null : { kind: "source", path };
}

export function Reader({ ws, store, research, now, placeName, onLeave, leaveLabel }: {
  ws: string;
  store: ResearchStore;
  research: Research;
  now: number;
  /** The name of an Idea or Main, or null when it is gone. */
  placeName: (id: string) => string | null;
  /** Closes the last page. */
  onLeave: () => void;
  leaveLabel: string;
}) {
  const at = research.reading.at(-1)!;
  const body = useRef<HTMLDivElement | null>(null);
  const kept = useRef(new Map<string, number>());
  // Both stay while a record is read, so the way back leads to the same list.
  const [query, setQuery] = useState("");
  const [level, setLevel] = useState<Level | null>(null);
  const { source, failed } = useSource(ws, store, research.root, at);
  const opens = useContext(OpensFiles);
  const loaded = at.kind !== "source" || source !== null || failed !== null;
  useLayoutEffect(() => {
    if (body.current && loaded) body.current.scrollTop = kept.current.get(keyOf(at)) ?? 0;
  }, [keyOf(at), loaded]);
  // The keyboard follows to the new page, unless the user is writing.
  useEffect(() => {
    if (!document.activeElement?.matches("textarea, input")) body.current?.focus({ preventScroll: true });
  }, [keyOf(at)]);

  const { notes } = research.map;
  const back = () => (research.reading.length > 1 ? store.back() : onLeave());
  const record = at.kind === "record" ? research.records.find((r) => r.name === at.name) ?? recordAt(research.records, at.name) : undefined;
  const path = source?.path ?? (at.kind === "source" ? at.path : null);
  const of = at.kind === "index" && at.noteId ? notes.find((n) => n.id === at.noteId) : undefined;
  const row = (key: string, name: string, note: string, run: () => void) => (
    <li key={key}><button type="button" className="rs-row" onClick={run}><span>{name}</span>{note && <small>{note}</small>}</button></li>
  );
  const openRecord = (r: AtlasRecord) => store.read({ kind: "record", name: r.name });
  const sourceRow = (p: string) => row(p, nameOf(p), p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "", () => store.read({ kind: "source", path: p }));
  const onMap = notes.filter((n) => (record ? n.history.some((h) => recordAt(research.records, h)?.name === record.name) : path !== null && n.files.includes(path)));
  const related = record ? relatedTo(research.records, record) : [];

  // The links of a record start at the history folder, those of a file at its own.
  const folder = record ? HISTORY : path?.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
  const readFile = useMemo(() => (written: string) => {
    const ref = refWithin(research, folder, written, record !== undefined);
    return ref && (() => store.read(ref));
  }, [research.records, research.root, research.state, folder, record?.name, store]);

  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const has = (...texts: string[]) => words.every((w) => texts.some((t) => t.toLowerCase().includes(w)));
  const own = of
    ? { records: [...new Set(of.history.flatMap((h) => recordAt(research.records, h) ?? []))], sources: [...new Set(of.files)], skipped: research.skipped.filter((name) => of.history.some((h) => nameOf(h) === name)) }
    : { records: research.records, sources: [...new Set(notes.flatMap((n) => n.files))].sort(), skipped: research.skipped };
  const records = own.records.filter((r) => has(r.title, r.name, r.body));
  const sources = own.sources.filter((p) => has(p));
  const empty = research.historyAway === null ? "This folder has no records yet, and no note names a file."
    : of ? "The records behind this note cannot be read here." : "No note names a file.";

  return (
    <div className="rs-reader" role="region" aria-label="Records and sources"
      onKeyDown={(e) => {
        if (e.key === "Escape" && !e.nativeEvent.isComposing) back();
      }}>
      <div className="ov-map-head">
        <ToolGroup><ToolButton icon="back" onClick={back}>{research.reading.length > 1 ? "Back" : leaveLabel}</ToolButton></ToolGroup>
        <span className="rs-kind">{at.kind === "record" ? "Record" : at.kind === "source" ? "Source" : of ? "Behind this note" : "Records and sources"}</span>
        {at.kind === "source" && (opens === "any" || (opens === "project" && source !== null)) && <OpenInApp key={keyOf(at)} ws={ws} root={research.root ?? ""} at={at} anyFile={opens === "any"} />}
      </div>
      <div className="rs-reader-body" ref={body} tabIndex={0} onScroll={(e) => loaded && kept.current.set(keyOf(at), e.currentTarget.scrollTop)}>
        <article key={keyOf(at)}>
          <FileReader.Provider value={readFile}>
            {record && (
              <>
                <h2>{record.title}</h2>
                <p className="rs-meta rs-facts">Recorded {dayOf(record.date, now)}{record.significance && <Significance of={record} />}</p>
                {record.superseded && <p className="rs-old">A later record replaced this one.</p>}
                <Prose source={bodyOf(record)} />
              </>
            )}
            {at.kind === "record" && !record && <p className="ov-quiet">{missing(research, nameOf(at.name))}</p>}
            {at.kind === "source" && (
              <>
                <h2>{source?.title ?? nameOf(at.path)}</h2>
                <p className="rs-meta">{[path, source?.modifiedAt && clock(source.modifiedAt, now)].filter(Boolean).join(", ")}</p>
                {failed !== null ? <p className="ov-quiet">{research.historyAway !== null && at.path.startsWith(`${HISTORY}/`) ? missing(research, "") : `Not opened: ${failed}.`}</p> : source ? <SourceBody source={source} /> : <p className="ov-quiet">Loading…</p>}
              </>
            )}
          </FileReader.Provider>
          {related.length > 0 && <section><h3>Related records</h3><RecordTable records={related} now={now} onOpen={openRecord} /></section>}
          {at.kind !== "index" && onMap.length > 0 && (
            <section>
              <h3>On the map</h3>
              <ul>{onMap.map((n) => row(n.id, noteName(n), research.links.filter((l) => l.noteId === n.id).flatMap((l) => placeName(l.place) ?? []).join(", "), () => store.showNote(n.id)))}</ul>
            </section>
          )}
          {at.kind === "index" && (
            <>
              {of && <h2>{noteName(of)}</h2>}
              {!of && own.records.length + own.sources.length >= SEARCH_FROM && (
                <input type="search" className="rs-search" placeholder="Search records and sources" aria-label="Search records and sources" value={query} onChange={(e) => setQuery(e.target.value)} />
              )}
              {own.records.length > 0 && <RecordList all={own.records} found={records} level={level} onLevel={setLevel} now={now} onOpen={openRecord} />}
              {sources.length > 0 && <section><h3>Sources on the map</h3><ul>{sources.map(sourceRow)}</ul></section>}
              {own.records.length + sources.length === 0 && (words.length > 0 || own.skipped.length === 0) && <p className="ov-quiet">{words.length > 0 ? "Nothing matches." : empty}</p>}
              {own.skipped.length > 0 && <p className="ov-quiet">Could not be read: {own.skipped.join(", ")}.</p>}
            </>
          )}
        </article>
      </div>
    </div>
  );
}

function useSource(ws: string, store: ResearchStore, root: string | null, at: Ref): { source: AtlasSource | null; failed: string | null } {
  const key = at.kind === "source" ? keyOf(at) : null;
  const [state, setState] = useState<{ key: string | null; source: AtlasSource | null; failed: string | null }>({ key: null, source: null, failed: null });
  useEffect(() => {
    if (at.kind !== "source" || root === null) return;
    let current = true;
    readAtlasSource(ws, { root, path: at.path, from: at.from }).then(
      (source) => current && setState({ key, source, failed: null }),
      (err: unknown) => {
        if (!current) return;
        setState({ key, source: null, failed: err instanceof Error ? err.message : String(err) });
        // Another window chose another project.
        if ((err as { status?: number }).status === 409) void store.load();
      },
    );
    return () => {
      current = false;
    };
  }, [ws, root, key]);
  return state.key === key ? state : { source: null, failed: null };
}

function OpenInApp({ ws, root, at, anyFile }: { ws: string; root: string; at: Extract<Ref, { kind: "source" }>; anyFile: boolean }) {
  const [note, setNote] = useState<string | null>(null);
  // The project's own routes take only the kinds of file they know. The page can still open the others as it does for a chat.
  const place = insideProject(root, at.from === "record" ? HISTORY : "", at.path);
  const open = () => openAtlasSource(ws, { root, path: at.path, from: at.from }).catch((err: unknown) => {
    if ((err as { status?: number }).status === 415 && place !== null && anyFile) return openFile(`${root}/${place}`, null);
    throw err;
  }).then(
    ({ result }) => setNote(result === "missing" ? "No file here now" : result === "revealed" ? "Shown in Finder" : null),
    (err: unknown) => setNote(err instanceof Error ? err.message : String(err)),
  );
  return <><span className="rs-note-line" role="status">{note}</span><ToolGroup><ToolButton onClick={() => void open()}>Open in app</ToolButton></ToolGroup></>;
}

function SourceBody({ source }: { source: AtlasSource }) {
  const separator = /\.csv$/i.test(source.path) ? "," : /\.tsv$/i.test(source.path) ? "\t" : null;
  const text = source.text ?? "";
  return (
    <Fragment>
      {source.kind === "image" && source.dataUrl ? <img className="rs-image" src={source.dataUrl} alt={source.title} />
        : source.kind !== "text" ? <p className="ov-quiet">This kind of file cannot be shown here. Open it in its own app.</p>
        : separator ? <Table rows={tableOf(text, separator)} />
        : /\.(?:md|markdown)$/i.test(source.path) ? <Prose source={text} />
        : <pre className="rs-plain" tabIndex={0}>{text}</pre>}
      {source.truncated && <p className="ov-quiet">Only the beginning is shown. Open it in its app to see the rest.</p>}
    </Fragment>
  );
}

function Table({ rows: [head = [], ...rows] }: { rows: string[][] }) {
  return (
    <>
      <div className="ov-prose"><div className="ov-prose-table" tabIndex={0}>
        <table>
          <thead><tr>{head.map((c, i) => <th key={i}>{c}</th>)}</tr></thead>
          <tbody>{rows.slice(0, ROWS_SHOWN).map((row, r) => <tr key={r}>{head.map((_, i) => <td key={i}>{row[i] ?? ""}</td>)}</tr>)}</tbody>
        </table>
      </div></div>
      {rows.length > ROWS_SHOWN && <p className="ov-quiet">The first {ROWS_SHOWN} of {rows.length} rows.</p>}
    </>
  );
}
