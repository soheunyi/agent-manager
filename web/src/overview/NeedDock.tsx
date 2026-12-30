// What waits for the user, docked above the message box.

import { useState, type ReactNode } from "react";
import { openAgent } from "../api.ts";
import { PushButton } from "./controls.tsx";
import type { Need } from "./model.ts";

export interface NeedActions {
  open: (agentId: string) => void;
  /** Resolves to false when nothing changed, so the buttons come back. */
  resolve: (need: Extract<Need, { kind: "idea" }>, accept: boolean) => Promise<boolean>;
  proceed: (need: Extract<Need, { kind: "held" }>) => Promise<boolean>;
  review: (need: Extract<Need, { kind: "held" }>) => void;
  answerLink: (need: Extract<Need, { kind: "link" }>, accept: boolean) => Promise<boolean>;
  selectIdea: (ideaId: string) => void;
}

/** For a list that holds stopped agents only: there is nothing to answer here, only a pane to go to. */
export const openOnly = (flash: (text: string, bad?: boolean) => void): NeedActions => ({
  open: (id) => {
    openAgent(id).then((r) => flash(`Opened: ${r.opened}`), (err: unknown) => flash(err instanceof Error ? err.message : String(err), true));
  },
  resolve: async () => false,
  proceed: async () => false,
  review: () => {},
  answerLink: async () => false,
  selectIdea: () => {},
});

const PROPOSAL: Record<string, string> = { new: "New agent", done: "Mark as done", dropped: "Drop" };
const OWN_PROPOSAL: Record<string, string> = { new: "Add this agent", done: "Mark this agent as done", dropped: "Drop this agent" };

/** `inIdea` leaves out the name of the Idea it stands in. */
function NeedItem({ need, act, inIdea }: { need: Need; act: NeedActions; inIdea: boolean }) {
  const [busy, setBusy] = useState(false);
  const run = (work: Promise<boolean>) => {
    setBusy(true);
    void work.finally(() => setBusy(false));
  };
  let kind: string;
  let title: ReactNode;
  let detail: string | null;
  let buttons: ReactNode;
  if (need.kind === "agent") {
    const { agent, idea } = need;
    kind = need.asks ? "Chat asks you something" : agent.dispatch || need.project ? "Worker stopped for permission" : "Chat stopped for permission";
    title = agent.dispatch?.task ?? agent.task?.text ?? agent.title;
    detail = [need.project, idea?.name].filter(Boolean).join(", ") || null;
    buttons = <PushButton onClick={() => act.open(agent.id)}>{agent.herdr ? "Go to pane" : "Open chat"}</PushButton>;
  } else if (need.kind === "idea") {
    const { idea } = need;
    kind = PROPOSAL[idea.pending ?? "new"] ?? "Proposal";
    title = <button type="button" onClick={() => act.selectIdea(idea.id)}>{idea.name}</button>;
    detail = (idea.pending === "new" ? idea.rationale || idea.description : idea.pendingReason) || "No reason given.";
    buttons = (
      <>
        <PushButton primary disabled={busy} onClick={() => run(act.resolve(need, true))}>Accept</PushButton>
        <PushButton disabled={busy} onClick={() => run(act.resolve(need, false))}>Reject</PushButton>
      </>
    );
  } else if (need.kind === "link") {
    kind = "Link these agents";
    title = `${need.names[0]} and ${need.names[1]}`;
    detail = need.link.rationale || "No reason given.";
    buttons = (
      <>
        <PushButton primary disabled={busy} onClick={() => run(act.answerLink(need, true))}>Accept</PushButton>
        <PushButton disabled={busy} onClick={() => run(act.answerLink(need, false))}>Reject</PushButton>
      </>
    );
  } else {
    const { held } = need;
    kind = "Exchange paused";
    title = `${held.fromIdeaName} and ${held.toIdeaName}`;
    detail = `They have woken each other ${held.wakeCount} times. Continue lets them carry on.`;
    buttons = (
      <>
        <PushButton disabled={busy} onClick={() => run(act.proceed(need))}>Continue</PushButton>
        <PushButton onClick={() => act.review(need)}>Read messages</PushButton>
      </>
    );
  }
  const own = inIdea && need.kind === "idea";
  return (
    <li className="ov-need-row">
      <div>
        <h3>{own ? OWN_PROPOSAL[need.idea.pending ?? "new"] ?? kind : title}</h3>
        {/* Inside a proposed Idea its reason is on the page already. */}
        {!(own && need.idea.pending === "new") && <p title={detail ?? undefined}>{own ? detail : `${kind}. ${detail ?? ""}`}</p>}
      </div>
      <div className="ov-need-actions">{buttons}</div>
    </li>
  );
}

/** What waits for the user, above the message box, so that a decision cannot scroll away. */
export function NeedDock({ needs, notices, act, inIdea, room }: {
  needs: Need[];
  notices: string[];
  act: NeedActions;
  inIdea: boolean;
  /** How many rows show before the rest are asked for. */
  room: number;
}) {
  const [all, setAll] = useState(false);
  const count = needs.length + notices.length;
  if (count === 0) return null;
  const shown = all ? needs : needs.slice(0, Math.max(0, room - notices.length));
  const more = needs.length - shown.length;
  return (
    <section className="ov-dock" aria-label="Needs you">
      <header>
        <h2>Needs you<span className="ov-count">{count}</span></h2>
        {(more > 0 || (all && count > room)) && <button type="button" className="ov-link" onClick={() => setAll(!all)}>{all ? "Show fewer" : `Show ${more} more`}</button>}
      </header>
      <ul>
        {notices.map((text) => <li key={text} className="ov-need-row"><div><h3>Sign-in</h3><p title={text}>{text}</p></div></li>)}
        {shown.map((need) => <NeedItem key={need.id} need={need} act={act} inIdea={inIdea} />)}
      </ul>
    </section>
  );
}
