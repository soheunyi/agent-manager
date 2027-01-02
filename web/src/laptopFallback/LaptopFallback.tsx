// Notes and History of this laptop, used without the Hub. The map, its editor and the reader are those of the normal
// page. What needs agents or the Hub is left out.

import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { MenuButton, PickMenu, PushButton, ToolButton, ToolGroup } from "../overview/controls.tsx";
import { OpensFiles } from "../overview/Prose.tsx";
import { Reader } from "../research/Reader.tsx";
import { historyAwayText } from "../research/notes.ts";
import { ResearchMap } from "../research/ResearchMap.tsx";
import { useResearch, useUnsaved } from "../research/store.ts";
import { Toast, useToast, type Flash } from "../Toast.tsx";
import { APPS, type AppId, type FallbackClient, type FallbackProject, type Stop } from "./client.ts";

const STOPPED: Record<Stop, string> = {
  key: "Saving has stopped, because the access key is not accepted any more. The server of this laptop may have started again with a new key.",
  unsealed: "Saving has stopped, because this laptop is not set aside for the Hub any more. Copy what is not saved, then open Atlas as usual.",
  other: "Saving has stopped, because another server answers at this address now.",
  silent: "Saving has stopped, because the server of this laptop does not answer.",
};
const REFUSED: Record<Stop, string> = {
  key: "This key is not accepted.",
  unsealed: "This laptop is not set aside for the Hub. Open Atlas as usual.",
  other: "Another server answers at this address.",
  silent: "The server of this laptop does not answer.",
};

function KeyForm({ client, label }: { client: FallbackClient; label: string }) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  return (
    <form className="lf-key" autoComplete="off" onSubmit={(e) => {
      e.preventDefault();
      if (busy || !text.trim()) return;
      setBusy(true);
      setText("");
      void client.connect(text).finally(() => setBusy(false));
    }}>
      <input type="password" autoComplete="off" spellCheck={false} aria-label="Access key of this laptop" placeholder="Access key of this laptop" value={text} onChange={(e) => setText(e.target.value)} />
      <PushButton primary type="submit" disabled={busy || !text.trim()}>{busy ? "Looking…" : label}</PushButton>
    </form>
  );
}

/** Apps are often opened with a double click. The menu closes with the first, so the second would reach what is behind it. */
function dropSecondClick() {
  const kinds = ["mousedown", "click", "dblclick"] as const;
  const end = () => {
    clearTimeout(timer);
    for (const kind of kinds) window.removeEventListener(kind, drop, true);
  };
  const drop = (e: MouseEvent) => {
    // The first press of another click.
    if (e.type === "mousedown") return void (e.detail < 2 && end());
    if (e.detail < 2) return;
    e.stopPropagation();
    e.preventDefault();
  };
  const timer = setTimeout(end, 600);
  for (const kind of kinds) window.addEventListener(kind, drop, true);
}

/** Opens an app of this laptop, and nothing in it. One choice is one request. */
function OpenApp({ client, flash }: { client: FallbackClient; flash: Flash }) {
  const [opening, setOpening] = useState<string | null>(null);
  const open = (app: AppId, name: string) => {
    dropSecondClick();
    setOpening(name);
    void client.openApp(app).then((answer) => {
      if (answer.result === "opened") flash(`${name} is open.`);
      else if (answer.result === "unsure") flash(`No clear answer. See if ${name} opened before you try again.`, true);
      else flash(`${name} was not opened: ${answer.why}.`, true);
    }).finally(() => setOpening(null));
  };
  return (
    <MenuButton icon="swap" label="Apps on this laptop" text={opening ? `Opening ${opening}…` : "Open app"}
      groups={[APPS.map(({ id, name }) => ({ label: name, disabled: opening !== null, onSelect: () => open(id, name) }))]} />
  );
}

export function LaptopFallback({ client }: { client: FallbackClient }) {
  const status = useSyncExternalStore(client.subscribe, client.get, client.get);
  const [chosen, setChosen] = useState<string | null>(null);
  const { toast, flash } = useToast();
  const unsaved = useUnsaved();
  const { projects, why } = status;
  const project = projects?.find((p) => p.projectId === chosen) ?? projects?.[0];
  if (!projects) {
    return (
      <main className="ov lf">
        <div className="lf-start">
          <h1>Notes and History on this laptop</h1>
          <p>You are working without the Hub. Chats, agents and shared work are off.</p>
          <KeyForm client={client} label="Open" />
          {why && <p className="lf-bad" role="alert">{REFUSED[why]}</p>}
          <p className="ov-quiet">The server makes a new key each time it starts. This page forgets the key when you reload or close it.</p>
        </div>
      </main>
    );
  }
  const twice = (p: FallbackProject) => projects.some((q) => q !== p && q.name === p.name);
  const label = (p: FallbackProject) => `${twice(p) ? `${p.name} (${p.root})` : p.name}${p !== project && unsaved.includes(p.projectId) ? ", not saved" : ""}`;
  return (
    <main className="ov lf">
      <div className="lf-line lf-top">
        <p><strong>You are working without the Hub.</strong> Chats, agents and shared work are off.</p>
        {status.state === "open" && <OpenApp client={client} flash={flash} />}
      </div>
      {status.state === "stopped" && (
        <div className="rs-save lf-stop" role="alert">
          <span>{STOPPED[why!]} Your words stay here until you close or reload this page.</span>
          {why === "key" ? <KeyForm client={client} label="Use this key" /> : <button type="button" className="ov-link" onClick={() => void client.connect()}>Look again</button>}
        </div>
      )}
      {status.state === "open" && !status.canSave && <p className="lf-line" role="status">Notes cannot be saved on this computer.</p>}
      {project ? (
        <OpensFiles.Provider value={status.canOpen && status.state === "open" ? "project" : "none"}>
          <ProjectView key={project.projectId} id={project.projectId} session={status.session} flash={flash} lead={
            <div className="ov-map-title">
              {projects.length > 1
                ? <PickMenu label="Project" value={project.projectId} options={projects.map((p) => ({ id: p.projectId, label: label(p) }))} onPick={setChosen} />
                : <h1 title={project.root}>{project.name}</h1>}
            </div>
          } />
        </OpensFiles.Provider>
      ) : <div className="lf-start"><p>No project of this laptop is on its list yet.</p></div>}
      <Toast toast={toast} />
    </main>
  );
}

function ProjectView({ id, session, lead, flash }: { id: string; session: number; lead: ReactNode; flash: Flash }) {
  const { store, research } = useResearch(id, true);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  const seen = useRef(session);
  useEffect(() => {
    if (seen.current === session) return;
    seen.current = session;
    void store.load();
  }, [session, store]);
  // Words in an open note are finished before its project goes out of sight, so that they are saved too.
  useEffect(() => () => store.finishOpen(), [store]);
  const reading = research.reading.length > 0;
  const section = (
    <section className="ov-map-pane is-map" aria-label="Notes and History">
      <div className="rs-layer" inert={reading}>
        <ResearchMap key={research.root ?? ""} store={store} research={research} lead={lead} expanded={false} hidden={reading} flash={flash} />
        {research.state === "absent" && (
          <div className="rs-blank" role="status">
            <h2>This project is not on the list of this laptop any more</h2>
            <ToolGroup><ToolButton onClick={() => void store.load()}>Look again</ToolButton></ToolGroup>
          </div>
        )}
      </div>
      {reading && <Reader ws={id} store={store} research={research} now={now} placeName={() => null} leaveLabel="Notes" onLeave={() => store.set({ reading: [] })} />}
    </section>
  );
  return (
    <>
      {/* It stands over the map and the reader, so both say it once. */}
      {research.state === "ready" && research.historyAway !== null && <p className="lf-line" role="status">{historyAwayText(research.historyAway)}</p>}
      {section}
    </>
  );
}
