// How an Idea gets its chat: one that exists, a new one, or none, and then Main looks after it.

import { useCallback, useEffect, useRef, useState } from "react";
import type { HubChatChoices, HubChatRef } from "../../../shared/hubChats.ts";
import type { AgentView, IdeaView, WorkstreamView } from "../../../shared/types.ts";
import { loadHubChats } from "../api.ts";
import { Icon } from "../icons.tsx";
import { useStored } from "../useStored.ts";
import { PickMenu, PushButton, ToolButton, ToolGroup } from "./controls.tsx";
import { hubChatOptions, machineLabel } from "./hubChat.ts";
import { APPS, chatOptions, newChat, startNote, type App, type ChatOption } from "./ideaChat.ts";
import { since, type World } from "./model.ts";

const FIRST = 5;
const isApp = (v: unknown): v is App => APPS.some((a) => a.id === v);

/** Ideas whose note was copied, with the chats known at that time. It outlives a look at another Idea. */
const started = new Map<string, { app: App; known: Set<string> }>();

export function ConnectChat({ idea, ideas, ws, world, current, findings, onConnect, onConnectHub, onCancel }: {
  idea: IdeaView;
  ideas: readonly IdeaView[];
  ws: WorkstreamView;
  world: World;
  /** The chat that would be replaced. */
  current: AgentView | null;
  findings: readonly string[];
  onConnect: (option: ChatOption) => Promise<unknown>;
  /** False when the server refused. */
  onConnectHub: (chat: HubChatRef, title: string) => Promise<boolean>;
  /** Set when the Idea has a chat to go back to. */
  onCancel: (() => void) | null;
}) {
  const [query, setQuery] = useState("");
  const [all, setAll] = useState(false);
  const [busy, setBusy] = useState(false);
  const [app, setApp] = useStored<App>("am-new-chat-app", "claude", isApp);
  const [, setTurn] = useState(0);
  const [hub, setHub] = useState<HubChatChoices | "loading">("loading");
  const [place, setAt] = useState<string | null>(idea.hubChat?.machine ?? null);
  /** The machine whose chats show. Null is this computer. */
  const at = hub !== "loading" && hub.state === "off" ? null : place;
  const looks = useRef(0);
  const open = useRef(false);
  const look = useCallback(() => {
    const turn = ++looks.current;
    // Only the last question counts, and none after the list is closed.
    const show = (found: HubChatChoices) => {
      if (looks.current === turn) setHub(found);
    };
    setHub("loading");
    loadHubChats().then(show, (err: unknown) => show({ state: "unreachable", reason: err instanceof Error ? err.message : String(err), machines: [] }));
  }, []);
  useEffect(() => {
    open.current = true;
    look();
    return () => {
      open.current = false;
      looks.current++;
    };
  }, [look]);
  const waiting = started.get(idea.id);
  const label = APPS.find((a) => a.id === (waiting?.app ?? app))!.label;
  const options = chatOptions(idea.id, current?.id ?? null, ws, world);
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const found = options.filter((o) => words.every((w) => `${o.agent.title} ${o.note}`.toLowerCase().includes(w)));
  const shown = all ? found : found.slice(0, FIRST);
  const known = hub === "loading" ? [] : hub.machines;
  const places = known.length > 0 ? known.map((m) => m.machine) : ["hub"];
  if (at !== null && !places.includes(at)) places.push(at);
  const machine = known.find((m) => m.machine === at) ?? null;
  const remote = machine && !machine.offline ? hubChatOptions(machine, idea.id, world.ideas, world.now) : [];
  const remoteFound = remote.filter((o) => words.every((w) => `${o.title} ${o.note}`.toLowerCase().includes(w)));
  const left = at === null ? found.length - shown.length : remoteFound.length - (all ? remoteFound.length : Math.min(FIRST, remoteFound.length));
  const kept = current?.title ?? idea.hubChat?.title ?? null;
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
        <h2>{kept ? "Use another chat" : "Connect a chat you already have"}</h2>
        <p>{current
          ? `“${current.title}” then leaves this project. It is not deleted, and the agent keeps its role and findings.`
          : kept ? `“${kept}” is then no longer connected. It is not deleted, and the agent keeps its role and findings.`
          : `A persistent agent has one connected chat${at === null ? ", and you talk to it here" : ""}. You can replace the chat later. The agent keeps its role and findings.`}</p>
        {(hub === "loading" ? place !== null || idea.hubChat : hub.state !== "off") && (
          <div className="ov-connect-where">
            <ToolGroup>
              {[null, ...places].map((m) => (
                <ToolButton key={m ?? ""} pressed={at === m} onClick={() => {
                  setAt(m);
                  setAll(false);
                }}>{m === null ? "This computer" : machineLabel(m)}</ToolButton>
              ))}
            </ToolGroup>
          </div>
        )}
        {at !== null && <p>{machineLabel(at) === "Hub Mac" ? "The Hub Mac" : at} keeps the conversation. You talk to the chat there, and it cannot ask for workers here.</p>}
        {(at === null || remote.length > 0) && <label className="ov-connect-find">
          <Icon name="search" />
          <input aria-label="Find a chat" placeholder="Find a chat" value={query} onChange={(e) => {
            setQuery(e.target.value);
            setAll(false);
          }} />
        </label>}
        {at !== null && (
          <>
            {hub !== "loading" && !machine && (
              <div className="ov-connect-row" role="status">
                <div><p>{hub.state === "unreachable" ? `The chats cannot be read: ${hub.reason}.` : "The hub does not share its chats with this computer yet."}</p></div>
                <PushButton onClick={look}>Try again</PushButton>
              </div>
            )}
            {hub === "loading" && <p role="status">Asking the hub…</p>}
            {machine?.offline && (
              <div className="ov-connect-row" role="status">
                <div><p>{machine.received ? `It last reported ${since(world.now - machine.received)}.` : "It has not reported yet."} You can connect a chat when it is back.</p></div>
                <PushButton onClick={look}>Try again</PushButton>
              </div>
            )}
            {machine && !machine.offline && remoteFound.length === 0 && (
              remote.length > 0 ? <p>No chat matches “{query.trim()}”.</p> : (
                <div className="ov-connect-row" role="status">
                  <div><p>It reports no Codex, Claude or Antigravity chat from the last day. Use the chat there once, then look again.</p></div>
                  <PushButton onClick={look}>Try again</PushButton>
                </div>
              )
            )}
            <ul>
              {machine && (all ? remoteFound : remoteFound.slice(0, FIRST)).map((o) => (
                <li key={`${o.chat.provider}:${o.chat.session}`}>
                  <div><strong>{o.title}</strong><small>{o.note}</small></div>
                  {o.free && (
                    <PushButton disabled={busy} aria-label={`Connect: ${o.title}`} onClick={() => {
                      setBusy(true);
                      const { provider, session } = o.chat;
                      void onConnectHub({ machine: machine.machine, enrollment: machine.enrollment, provider, session }, o.title).then((done) => {
                        setBusy(false);
                        if (!done && open.current) look();
                      });
                    }}>Connect</PushButton>
                  )}
                </li>
              ))}
            </ul>
          </>
        )}
        {at === null && <ul>
          {shown.map((o) => (
            <li key={o.agent.key}>
              <div><strong>{o.agent.title || "Untitled chat"}</strong><small>{o.note}</small></div>
              <PushButton disabled={busy} aria-label={`${o.seat ? "Move here" : "Connect"}: ${o.agent.title}`} onClick={() => connect(o)}>{o.seat ? "Move here" : "Connect"}</PushButton>
            </li>
          ))}
        </ul>}
        {at === null && found.length === 0 && <p>{query.trim() ? `No chat matches “${query.trim()}”.` : "No free chat was found. Chats show up here once they have been used."}</p>}
        {left > 0 && <button type="button" className="ov-link" onClick={() => setAll(true)}>Show {left} more</button>}
      </section>
      {at === null && <section>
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
      </section>}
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
