// Which research project stands behind a workstream. Only the user chooses it, since a folder name can mislead.

import { useEffect, useState } from "react";
import type { AtlasChoices, AtlasView } from "../../../shared/projectAtlas.ts";
import { atlasChoices, chooseAtlasProject } from "../api.ts";
import { PushButton } from "../overview/controls.tsx";
import type { Research, ResearchStore } from "./store.ts";

type AtlasChoice = AtlasChoices["choices"][number];
const holds = (c: AtlasChoice): string => (c.map && c.history ? "Map and history" : c.map ? "Map" : c.history ? "History" : "No map or history yet");

/** Goes to another project, or to none for a null root, and says how that went. */
export async function switchProject(store: ResearchStore, root: string | null, choose: () => Promise<AtlasView>): Promise<{ ok: boolean; text: string }> {
  try {
    // The words in an open note belong to the project that is there now.
    store.finishOpen();
    await store.save();
    if (store.unsaved) throw new Error("your last change to this map is not saved yet");
    const view = await choose();
    const taken = store.take(view);
    if (!taken) return { ok: false, text: `${root === null ? "Disconnected" : "Connected"}, but this page still shows the folder before, because it has a change that is not saved` };
    if (view.state === "unavailable") return { ok: false, text: `Connected, but the research map cannot be read: ${view.reason}` };
    if (view.state === "off") return { ok: true, text: "Disconnected. The files in the folder are as they were." };
    store.setMode("research");
    return { ok: true, text: `Connected: ${view.project}` };
  } catch (err) {
    return { ok: false, text: `${root === null ? "Not disconnected" : "Not connected"}: ${err instanceof Error ? err.message : String(err)}` };
  }
}

export function ProjectSheet({ ws, store, research, onDone }: {
  ws: string;
  store: ResearchStore;
  research: Research;
  onDone: (text: string) => void;
}) {
  const [choices, setChoices] = useState<AtlasChoice[] | null>(null);
  const [path, setPath] = useState("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  useEffect(() => {
    let current = true;
    atlasChoices(ws).then((r) => current && setChoices(r.choices), () => current && setChoices([]));
    return () => {
      current = false;
    };
  }, [ws]);
  const choose = async (root: string | null) => {
    // Enter in the field works also while its button is off.
    if (busy) return;
    setBusy(true);
    setFailed(null);
    const { ok, text } = await switchProject(store, root, () => chooseAtlasProject(ws, root));
    setBusy(false);
    if (ok) onDone(text);
    else setFailed(text);
  };
  const rest = (choices ?? []).filter((c) => c.root !== research.root);
  const written = path.trim();
  return (
    <div className="rs-project">
      <p>Choose the folder on this computer that holds the work of this project. The page then shows its research map and its history beside Main. Your files stay where they are, and no chat is told.</p>
      {research.root && (
        <section>
          <h3>Connected now</h3>
          <div className="rs-choice"><span>{research.root}</span><PushButton disabled={busy} onClick={() => void choose(null)}>Disconnect</PushButton></div>
        </section>
      )}
      {(!research.root || rest.length > 0) && (
        <section>
          <h3>{research.root ? "Use another folder" : "Folders your chats here work in"}</h3>
          {choices === null && <p className="ov-quiet">Looking…</p>}
          {choices !== null && rest.length === 0 && <p className="ov-quiet">None found.</p>}
          {rest.map((c) => (
            <div key={c.root} className="rs-choice">
              <span>{c.root}<small>{holds(c)}</small></span>
              <PushButton disabled={busy} aria-label={`Connect ${c.root}`} onClick={() => void choose(c.root)}>Connect</PushButton>
            </div>
          ))}
        </section>
      )}
      <form onSubmit={(e) => {
        e.preventDefault();
        if (written) void choose(written);
      }}>
        <label htmlFor="rs-path">Another folder</label>
        <div className="rs-choice">
          <input id="rs-path" value={path} placeholder="/Users/you/project" spellCheck={false} autoComplete="off" onChange={(e) => setPath(e.target.value)} />
          <PushButton disabled={busy || !written} onClick={() => written && void choose(written)}>Connect</PushButton>
        </div>
      </form>
      {failed !== null && <p className="rs-failed" role="alert">{failed}.</p>}
    </div>
  );
}
