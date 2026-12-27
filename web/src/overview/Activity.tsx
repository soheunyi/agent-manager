// Everything that runs in a workstream and what the chats wrote to each other, opened over the page when it is wanted.

import type { EligibleDestination } from "../../../shared/router.ts";
import type { FollowedUnavailable, WorkstreamView } from "../../../shared/types.ts";
import { GlyphMark, PushButton } from "./controls.tsx";
import { kindName, mergeMessages, type ActiveRow } from "./model.ts";
import { MessageList } from "./SidePanel.tsx";
import { useMessages } from "./useMessages.ts";

/** Messages of more chats than this would mean a request each, every refresh. */
const MAX_LOGS = 12;

export function Activity({ ws, rows, lost, targets, nameOf, now, onOpen, onSelectIdea, onRemove }: {
  ws: WorkstreamView;
  rows: ActiveRow[];
  /** Linked chats that no app lists now. */
  lost: FollowedUnavailable[];
  targets: EligibleDestination[];
  nameOf: (agentId: string) => string;
  now: number;
  onOpen: (agentId: string) => void;
  onSelectIdea: (ideaId: string) => void;
  onRemove: (chat: FollowedUnavailable) => void;
}) {
  const log = useMessages(targets.slice(0, MAX_LOGS).map((t) => t.agent.id));
  const notes = mergeMessages((log.logs ?? []).map((l) => ({ to: nameOf(l.to), messages: l.messages })), nameOf);
  return (
    <div className="ov-activity">
      <section>
        <h3>Active agents</h3>
        {rows.length === 0 && <p className="ov-quiet">No agent is working here now.</p>}
        <ul>
          {rows.map(({ agent, idea, glyph, task, state }) => (
            <li key={agent.key} className="ov-agent">
              <GlyphMark glyph={glyph} />
              <button type="button" className="ov-agent-task" title={`Open: ${task}`} disabled={!agent.id} onClick={() => onOpen(agent.id)}>{task}</button>
              {idea
                ? <button type="button" className="ov-agent-idea" title={idea.name} onClick={() => onSelectIdea(idea.id)}>{idea.name}</button>
                : <span className="ov-agent-idea">{agent.id === ws.mainId ? "Main" : ""}</span>}
              <span className="ov-agent-kind">{kindName(agent)}</span>
              <span className="ov-agent-state">{state}</span>
            </li>
          ))}
        </ul>
      </section>
      <MessageList notes={notes} failed={log.failed} now={now} />
      {lost.length > 0 && (
        <section className="ov-lost">
          <h3>Chats not found now</h3>
          <ul>
            {lost.map((a) => (
              <li key={a.id}>
                <div>
                  <span>{a.title || "Untitled chat"}</span>
                  <small>{a.reason}</small>
                </div>
                <PushButton onClick={() => onRemove(a)}>Remove</PushButton>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
