// The right panel: what needs the user, then the latest messages. A selected Idea takes its place.

import { useState, type ReactNode } from "react";
import { Icon } from "../icons.tsx";
import { GlyphMark, IconButton, PushButton, ToolGroup } from "./controls.tsx";
import { clock, since, type Need, type Note } from "./model.ts";

export interface NeedActions {
  open: (agentId: string) => void;
  /** Resolves to false when nothing changed, so the buttons come back. */
  resolve: (need: Extract<Need, { kind: "idea" }>, accept: boolean) => Promise<boolean>;
  proceed: (need: Extract<Need, { kind: "held" }>) => Promise<boolean>;
  review: (need: Extract<Need, { kind: "held" }>) => void;
  selectIdea: (ideaId: string) => void;
}

const PROPOSAL: Record<string, string> = { new: "New Idea", done: "Mark as done", dropped: "Drop" };
const OWN_PROPOSAL: Record<string, string> = { new: "Add this Idea", done: "Mark this Idea as done", dropped: "Drop this Idea" };

/** `row` is one line above a message box; `inIdea` leaves out the name of the Idea it stands in. */
function NeedItem({ need, now, act, row, inIdea }: { need: Need; now: number; act: NeedActions; row?: boolean; inIdea?: boolean }) {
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
    kind = agent.dispatch ? "Worker stopped for permission" : "Chat stopped for permission";
    title = agent.dispatch?.task ?? agent.task?.text ?? agent.title;
    detail = idea?.name ?? null;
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
  if (row) {
    const own = inIdea && need.kind === "idea";
    return (
      <li className="ov-need-row">
        <div>
          <h3>{own ? OWN_PROPOSAL[need.idea.pending ?? "new"] ?? kind : title}</h3>
          <p title={detail ?? undefined}>{own ? detail : `${kind}. ${detail ?? ""}`}</p>
        </div>
        <div className="ov-need-actions">{buttons}</div>
      </li>
    );
  }
  return (
    <li className="ov-need">
      <div className="ov-need-kind">
        <span>{kind}</span>
        {need.at !== null && <time dateTime={new Date(need.at).toISOString()}>{since(now - need.at)}</time>}
      </div>
      <h3>{title}</h3>
      {detail && <p>{detail}</p>}
      <div className="ov-need-actions">{buttons}</div>
    </li>
  );
}

export function NeedList({ needs, notices, now, act }: { needs: Need[]; notices: string[]; now: number; act: NeedActions }) {
  if (needs.length + notices.length === 0) return <p className="ov-quiet">Nothing is waiting for you.</p>;
  return (
    <ul className="ov-needs">
      {notices.map((text) => (
        <li key={text} className="ov-need">
          <div className="ov-need-kind">Sign-in</div>
          <p>{text}</p>
        </li>
      ))}
      {needs.map((need) => <NeedItem key={need.id} need={need} now={now} act={act} />)}
    </ul>
  );
}

/** What waits for the user, above the message box, so that a decision cannot scroll away. */
export function NeedDock({ needs, notices, now, act, inIdea, room }: {
  needs: Need[];
  notices: string[];
  now: number;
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
        {shown.map((need) => <NeedItem key={need.id} need={need} now={now} act={act} row inIdea={inIdea} />)}
      </ul>
    </section>
  );
}

export function MessageList({ notes, failed, now }: { notes: Note[]; failed: boolean; now: number }) {
  const [all, setAll] = useState(false);
  if (notes.length === 0 && !failed) return null;
  return (
    <section className="ov-messages">
      <h2>Messages</h2>
      {failed && <p className="ov-quiet">Messages could not be loaded. Trying again soon.</p>}
      <ul>
        {notes.slice(0, all ? 40 : 4).map((n) => (
          <li key={n.id}>
            <div className="ov-message-head">
              <span className="ov-message-who"><span>{n.from}</span> to <span>{n.to}</span></span>
              <time dateTime={new Date(n.at).toISOString()}>{clock(n.at, now)}</time>
            </div>
            <p>{n.text}</p>
            {n.state && <span className="ov-message-state">{n.state}</span>}
          </li>
        ))}
      </ul>
      {notes.length > 4 && <button type="button" className="ov-link" onClick={() => setAll(!all)}>{all ? "Show fewer" : "Show earlier"}</button>}
    </section>
  );
}

/** What stands in for a closed panel: how much waits, and the way in. */
export function PanelButton({ count, onOpen }: { count: number; onOpen: () => void }) {
  return (
    <button type="button" className="ov-tool" onClick={onOpen} aria-label={count > 0 ? `${count} waiting for you` : "Open the panel"}>
      {count > 0 ? <><GlyphMark glyph="need" /><span>{count}</span></> : <Icon name="panel" />}
    </button>
  );
}

export function SidePanel({ open, narrow, count, selected, onOpen, onClose, onBack, inspectorRef, composer, children }: {
  open: boolean;
  /** A phone has no room for the strip: the page bar holds a PanelButton instead. */
  narrow: boolean;
  count: number;
  selected: boolean;
  onOpen: () => void;
  onClose: () => void;
  /** Leaves the selected Idea. */
  onBack: () => void;
  inspectorRef: (el: HTMLElement | null) => void;
  composer: ReactNode;
  children: ReactNode;
}) {
  if (!open) {
    if (narrow) return null;
    return (
      <aside className="ov-strip" aria-label="Needs you, closed">
        <ToolGroup><IconButton icon="panel" label="Open the panel" onClick={onOpen} /></ToolGroup>
        {count > 0 && (
          <button type="button" className="ov-strip-count" onClick={onOpen} aria-label={`${count} waiting for you`}>
            <GlyphMark glyph="need" />
            {count}
          </button>
        )}
      </aside>
    );
  }
  const title = <>Needs you{count > 0 && <span className="ov-count">{count}</span>}</>;
  return (
    <aside className="ov-panel" aria-label={selected ? "Idea" : "Needs you"}>
      <header className="ov-panel-head">
        {selected ? <button type="button" className="ov-back" onClick={onBack}>{title}</button> : <h2>{title}</h2>}
        <ToolGroup>
          {selected
            ? <IconButton icon="close" label="Close this Idea" onClick={onBack} />
            : <IconButton icon="panel" label="Close the panel" onClick={onClose} />}
        </ToolGroup>
      </header>
      <div className="ov-panel-body">
        {selected ? <div className="ov-inspector" ref={inspectorRef} /> : children}
      </div>
      {composer}
    </aside>
  );
}
