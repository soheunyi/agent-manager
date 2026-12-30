// Finds the chat that a message is for, across all projects, and sends it there.

import { useRef, useState } from "react";
import type { RouterCandidateView, RouterFindResponse, WorkstreamView } from "../../../shared/types.ts";
import { findRouterTargets, sendRouterMessage } from "../api.ts";
import { PushButton } from "./controls.tsx";
import { kindName } from "./model.ts";

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));
const nameOf = (c: RouterCandidateView): string => (c.placeKind === "main" ? "Main" : c.ideaName ?? c.title);

export function FindChat({ workstreams, draft, onDraft }: { workstreams: readonly WorkstreamView[]; draft: string; onDraft: (text: string) => void }) {
  const [wsId, setWsId] = useState("");
  /** Sends without another click, but only when the server says that one chat clearly matches. */
  const [auto, setAuto] = useState(false);
  const [found, setFound] = useState<RouterFindResponse | null>(null);
  const [pickedId, setPickedId] = useState<string | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ text: string; bad: boolean } | null>(null);
  // A second try with the same text and chat keeps its ID, so the server never delivers it twice.
  const attempt = useRef<{ id: string; what: string } | null>(null);
  const text = draft.trim();
  const picked = found?.candidates.find((c) => c.agentId === pickedId) ?? null;

  const pick = (id: string | null) => {
    setPickedId(id);
    setConfirmed(false);
  };
  const deliver = async (to: RouterCandidateView, mode: "send" | "auto") => {
    const what = JSON.stringify([to.agentId, mode, text]);
    if (attempt.current?.what !== what) attempt.current = { id: crypto.randomUUID(), what };
    const sent = await sendRouterMessage({
      draftId: attempt.current.id,
      targetAgentId: to.agentId,
      expectedWorkstreamId: to.workstreamId,
      expectedIdeaId: to.ideaId,
      expectedProvider: to.provider,
      expectedKind: to.kind,
      expectedSessionId: to.liveSessionId,
      expectedPaneId: to.livePaneId,
      text,
      mode,
      confirmed: mode === "send" && (!to.requiresConfirmation || confirmed),
      query: text,
    });
    attempt.current = null;
    onDraft("");
    setFound(null);
    pick(null);
    setNote({ text: `${sent.targetTitle}: ${sent.deliveryNote}`, bad: sent.deliveryState === "uncertain" });
  };
  /** The draft stays when anything fails. */
  const run = async (work: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setNote(null);
    try {
      await work();
    } catch (err) {
      setNote({ text: errorText(err), bad: true });
    } finally {
      setBusy(false);
    }
  };
  const find = () => run(async () => {
    const response = await findRouterTargets({ query: text, workstreamId: wsId || undefined, limit: 6 });
    setFound(response);
    pick(response.candidates[0]?.agentId ?? null);
    if (auto && response.autoEligible && response.candidates[0]) await deliver(response.candidates[0], "auto");
  });

  return (
    <form className="ov-find" onSubmit={(e) => {
      e.preventDefault();
      if (text) void find();
    }}>
      <textarea autoFocus rows={3} value={draft} disabled={busy} aria-label="Message" placeholder="Write the message. The app looks for the chat it is about." onChange={(e) => {
        onDraft(e.target.value);
        setNote(null);
      }} />
      <div className="ov-find-row">
        <select aria-label="Look in" value={wsId} onChange={(e) => {
          setWsId(e.target.value);
          setFound(null);
        }}>
          <option value="">All projects</option>
          {workstreams.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
        </select>
        <label><input type="checkbox" checked={auto} onChange={(e) => setAuto(e.target.checked)} /> Send at once if one chat clearly matches</label>
        <PushButton type="submit" primary={!picked} disabled={busy || !text}>{busy ? "Working…" : "Find chats"}</PushButton>
      </div>
      {note && <p className={note.bad ? "ov-problem" : "ov-quiet"} role={note.bad ? "alert" : "status"}>{note.text}</p>}
      {found && (
        <>
          {found.ambiguityReason && <p className="ov-quiet">{found.ambiguityReason}</p>}
          <div role="radiogroup" aria-label="Chats">
            {found.candidates.map((c) => (
              <label key={c.agentId}>
                <input type="radio" name="find-chat" checked={c.agentId === pickedId} onChange={() => pick(c.agentId)} />
                <span>
                  <strong>{nameOf(c)}</strong>
                  <small>{[c.workstreamName, kindName({ kind: c.kind }), c.targetRef].join(", ")}</small>
                </span>
              </label>
            ))}
          </div>
          {picked?.requiresConfirmation && (
            <label><input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} /> This match is a guess or from an older chat. Send it there anyway</label>
          )}
          {picked && (
            <div className="ov-find-row">
              <PushButton type="button" primary disabled={busy || !text || (picked.requiresConfirmation && !confirmed)} onClick={() => void run(() => deliver(picked, "send"))}>
                Send
              </PushButton>
            </div>
          )}
        </>
      )}
    </form>
  );
}
