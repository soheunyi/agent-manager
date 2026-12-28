// How an Idea gets its chat: one that exists, a new one, or none, and then Main looks after it.

import { useState } from "react";
import type { AgentView, IdeaView, WorkstreamView } from "../../../shared/types.ts";
import { Icon } from "../icons.tsx";
import { useStored } from "../useStored.ts";
import { PickMenu, PushButton } from "./controls.tsx";
import { APPS, chatOptions, newChat, startNote, type App, type ChatOption } from "./ideaChat.ts";
import type { World } from "./model.ts";

const FIRST = 5;
const isApp = (v: unknown): v is App => APPS.some((a) => a.id === v);

/** Ideas whose note was copied, with the chats known at that time. It outlives a look at another Idea. */
const started = new Map<string, { app: App; known: Set<string> }>();

export function ConnectChat({ idea, ideas, ws, world, current, findings, onConnect, onCancel }: {
  idea: IdeaView;
  ideas: readonly IdeaView[];
  ws: WorkstreamView;
  world: World;
  /** The chat that would be replaced. */
  current: AgentView | null;
  findings: readonly string[];
  onConnect: (option: ChatOption) => Promise<unknown>;
  /** Set when the Idea has a chat to go back to. */
  onCancel: (() => void) | null;
}) {
  const [query, setQuery] = useState("");
  const [all, setAll] = useState(false);
  const [busy, setBusy] = useState(false);
  const [app, setApp] = useStored<App>("am-new-chat-app", "claude", isApp);
  const [, setTurn] = useState(0);
  const waiting = started.get(idea.id);
  const label = APPS.find((a) => a.id === (waiting?.app ?? app))!.label;
  const options = chatOptions(idea.id, current?.id ?? null, ws, world);
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const found = options.filter((o) => words.every((w) => `${o.agent.title} ${o.note}`.toLowerCase().includes(w)));
  const shown = all ? found : found.slice(0, FIRST);
  const arrived = waiting && newChat(options, waiting.app, waiting.known, idea.name);

  const connect = (option: ChatOption) => {
    setBusy(true);
    void onConnect(option).finally(() => setBusy(false));
    started.delete(idea.id);
  };
  const copy = async () => {
    const note = startNote(idea, ideas.find((i) => i.id === idea.parentId) ?? null, ws, findings);
    try {
      await navigator.clipboard.writeText(note);
    } catch {
      window.prompt("Copy the note:", note); // no clipboard outside a secure page
    }
    if (!waiting) started.set(idea.id, { app, known: new Set(world.agents.map((a) => a.key)) });
    setTurn((n) => n + 1);
  };
  const stop = () => {
    started.delete(idea.id);
    setTurn((n) => n + 1);
  };

  return (
    <div className="ov-chat-col is-top ov-connect">
      <section>
        <h2>{current ? "Use another chat" : "Connect a chat you already have"}</h2>
        <p>{current
          ? `“${current.title}” then leaves this project. It is not deleted, and the agent keeps its role and findings.`
          : "A persistent agent has one connected chat, and you talk to it here. You can replace the chat later. The agent keeps its role and findings."}</p>
        <label className="ov-connect-find">
          <Icon name="search" />
          <input aria-label="Find a chat" placeholder="Find a chat" value={query} onChange={(e) => {
            setQuery(e.target.value);
            setAll(false);
          }} />
        </label>
        <ul>
          {shown.map((o) => (
            <li key={o.agent.key}>
              <div><strong>{o.agent.title || "Untitled chat"}</strong><small>{o.note}</small></div>
              <PushButton disabled={busy} aria-label={`${o.seat ? "Move here" : "Connect"}: ${o.agent.title}`} onClick={() => connect(o)}>{o.seat ? "Move here" : "Connect"}</PushButton>
            </li>
          ))}
        </ul>
        {found.length === 0 && <p>{query.trim() ? `No chat matches “${query.trim()}”.` : "No free chat was found. Chats show up here once they have been used."}</p>}
        {found.length > shown.length && <button type="button" className="ov-link" onClick={() => setAll(true)}>Show {found.length - shown.length} more</button>}
      </section>
      <section>
        {!waiting ? (
          <div className="ov-connect-row">
            <div>
              <h2>Start a new one</h2>
              <p>You get a short note to paste, with this agent’s role and what is known so far.</p>
            </div>
            <PickMenu label="App for the new chat" value={app} options={APPS} onPick={setApp} />
            <PushButton onClick={() => void copy()}>Copy the note</PushButton>
          </div>
        ) : arrived ? (
          <div className="ov-connect-row" role="status">
            <div>
              <h2>Is this the one?</h2>
              <p><strong>{arrived.agent.title || "Untitled chat"}</strong><br />{arrived.note}</p>
            </div>
            <PushButton onClick={() => {
              waiting.known.add(arrived.agent.key);
              setTurn((n) => n + 1);
            }}>Not this one</PushButton>
            <PushButton primary disabled={busy} onClick={() => connect(arrived)}>Connect</PushButton>
          </div>
        ) : (
          <div className="ov-connect-row" role="status">
            <div>
              <h2>Note copied</h2>
              <p>Paste it into a new {label} chat. The chat shows up here once it starts.</p>
            </div>
            <PushButton onClick={stop}>Cancel</PushButton>
            <PushButton onClick={() => void copy()}>Copy again</PushButton>
          </div>
        )}
      </section>
      {onCancel ? (
        <section><button type="button" className="ov-link" onClick={onCancel}>Keep the chat it has</button></section>
      ) : (
        <section>
          <h2>{ws.mainId ? "Or leave it with Main" : "This project has no Main chat"}</h2>
          <p>{ws.mainId
            ? "Nothing to set up. Main looks after this agent’s work until it has a chat, and a message you write below goes to Main."
            : "The first chat that joins a project becomes its Main. To avoid that, choose the Main chat first, under Main."}</p>
        </section>
      )}
    </div>
  );
}
