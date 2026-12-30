// Finds the chat that a message is for, across all projects, and sends it there.

import { useState } from "react";
import type { RouterCandidateView, RouterFindResponse, WorkstreamView } from "../../../shared/types.ts";
import { findRouterTargets, sendRouterMessage } from "../api.ts";
import { leftOf } from "../leftOf.ts";
import { useMounted } from "../useMounted.ts";
import { PushButton } from "./controls.tsx";
import type { Change } from "./MessageBox.tsx";
import { kindName } from "./model.ts";
import type { Flash } from "./WorkstreamPage.tsx";

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));
const nameOf = (c: RouterCandidateView): string => (c.placeKind === "main" ? "Main" : c.ideaName ?? c.title);

/**
 * The ID of each message that is not known to have arrived, by chat and text. A second try keeps it, so the server
 * never delivers the message twice. It outlives the sheet, which can close while a message is on its way.
 */
const unsent = new Map<string, string>();

export function FindChat({ workstreams, draft, onDraft, flash }: {
  workstreams: readonly WorkstreamView[];
  draft: string;
  onDraft: (text: Change<string>) => void;
  /** Says how a message fared when the sheet closed before that was known. */
  flash: Flash;
}) {
  const [wsId, setWsId] = useState("");
  /** Sends without another click, but only when the server says that one chat clearly matches. */
  const [auto, setAuto] = useState(false);
  const [found, setFound] = useState<RouterFindResponse | null>(null);
  const [pickedId, setPickedId] = useState<string | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ text: string; bad: boolean } | null>(null);
  const mounted = useMounted();
  const text = draft.trim();
  const picked = found?.candidates.find((c) => c.agentId === pickedId) ?? null;

  const say = (text: string, bad: boolean) => (mounted.current ? setNote({ text, bad }) : flash(text, bad));
  const pick = (id: string | null) => {
    setPickedId(id);
    setConfirmed(false);
  };
  const deliver = async (to: RouterCandidateView, mode: "send" | "auto") => {
    const what = JSON.stringify([to.agentId, text]);
    const id = unsent.get(what) ?? crypto.randomUUID();
    unsent.set(what, id);
    const sent = await sendRouterMessage({
      draftId: id,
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
    unsent.delete(what);
    onDraft((now) => leftOf(now, draft));
    setFound(null);
    pick(null);
    say(`${sent.targetTitle}: ${sent.deliveryNote}`, sent.deliveryState === "uncertain");
  };
  /** The draft stays when anything fails. */
  const run = async (work: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setNote(null);
    try {
      await work();
    } catch (err) {
      say(errorText(err), true);
    } finally {
      setBusy(false);
    }
  };
  const find = () => run(async () => {
    const response = await findRouterTargets({ query: text, workstreamId: wsId || undefined, limit: 6 });
    if (!mounted.current) {
      if (auto) flash("Your message was not sent, because you closed the window first. It is still there.", true);
      return;
    }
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
        <select aria-label="Look in" value={wsId} disabled={busy} onChange={(e) => {
          setWsId(e.target.value);
          setFound(null);
        }}>
          <option value="">All projects</option>
          {workstreams.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
        </select>
        <label><input type="checkbox" checked={auto} disabled={busy} onChange={(e) => setAuto(e.target.checked)} /> Send at once if one chat clearly matches</label>
        <PushButton type="submit" primary={!picked} disabled={busy || !text}>{busy ? "Working…" : "Find chats"}</PushButton>
      </div>
      {note && <p className={note.bad ? "ov-problem" : "ov-quiet"} role={note.bad ? "alert" : "status"}>{note.text}</p>}
      {found && (
        <>
          {found.ambiguityReason && <p className="ov-quiet">{found.ambiguityReason}</p>}
          <div role="radiogroup" aria-label="Chats">
            {found.candidates.map((c) => (
              <label key={c.agentId}>
                <input type="radio" name="find-chat" checked={c.agentId === pickedId} disabled={busy} onChange={() => pick(c.agentId)} />
                <span>
                  <strong>{nameOf(c)}</strong>
                  <small>{[c.workstreamName, kindName({ kind: c.kind }), c.targetRef].join(", ")}</small>
                </span>
              </label>
            ))}
          </div>
          {picked?.requiresConfirmation && (
            <label><input type="checkbox" checked={confirmed} disabled={busy} onChange={(e) => setConfirmed(e.target.checked)} /> This match is a guess or from an older chat. Send it there anyway</label>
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
