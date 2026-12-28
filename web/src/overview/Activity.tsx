// The record of a workstream, in the conversation's place: who works now, then everything that was sent, found or proposed.

import { useEffect, useMemo, useState } from "react";
import type { EligibleDestination } from "../../../shared/router.ts";
import type { FindingView, FollowedUnavailable, IdeaView, WorkstreamView } from "../../../shared/types.ts";
import { ideaFindings } from "../api.ts";
import { decisionRows, logDays, lookRow, messageRows, timeOf, type LogKind, type LogRow } from "./activityLog.ts";
import { GlyphMark, PickMenu, PushButton } from "./controls.tsx";
import { kindName, mergeMessages, type ActiveRow, type Need } from "./model.ts";
import { PlainProse } from "./Prose.tsx";
import { ScrollPane } from "./ScrollPane.tsx";
import { useMessages } from "./useMessages.ts";

/** Each chat and each Idea is a request of its own, so a very large workstream shows its first ones. */
const MAX_LOGS = 12;
const MAX_IDEAS = 40;
export const ROWS_SHOWN = 60;
export const activityPlace = (wsId: string, filter: LogKind | null): string => `activity:${wsId}:${filter}`;

const FILTERS: { id: LogKind | null; label: string }[] = [
  { id: null, label: "Everything" },
  { id: "message", label: "Messages" },
  { id: "finding", label: "Findings" },
  { id: "decision", label: "Decisions" },
];

/** Every finding of these Ideas. Until they arrive, and where one fails, the latest finding from the snapshot stands in. */
function useAllFindings(ideas: readonly IdeaView[]): { idea: IdeaView; finding: FindingView }[] {
  const found = ideas.filter((i) => i.latestFinding).slice(0, MAX_IDEAS);
  const key = JSON.stringify(found.map((i) => [i.id, i.latestFinding!.at]));
  const [all, setAll] = useState<ReadonlyMap<string, FindingView[]>>(new Map());
  useEffect(() => {
    let live = true;
    void Promise.allSettled(found.map((i) => ideaFindings(i.id))).then((results) => {
      if (live) setAll(new Map(results.flatMap((r, n) => (r.status === "fulfilled" ? [[found[n]!.id, r.value] as const] : []))));
    });
    return () => {
      live = false;
    };
  }, [key]);
  return found.flatMap((idea) => (all.get(idea.id) ?? [idea.latestFinding!]).map((finding) => ({ idea, finding })));
}

export function ActivityFilter({ value, onChange }: { value: LogKind | null; onChange: (kind: LogKind | null) => void }) {
  return <PickMenu label="Show" value={value} options={FILTERS} onPick={onChange} />;
}

export function Activity({ ws, ideas, rootFinding, needs, rows, lost, targets, filter, limit, onLimit, lookedAt, nameOf, now, onOpen, onSelectIdea, onRemove }: {
  ws: WorkstreamView;
  ideas: IdeaView[];
  rootFinding: FindingView | null;
  needs: Need[];
  rows: ActiveRow[];
  /** Linked chats that no app lists now. */
  lost: FollowedUnavailable[];
  targets: EligibleDestination[];
  filter: LogKind | null;
  /** How many rows of the record show. The page keeps it, so that the way back from an Idea finds them again. */
  limit: number;
  onLimit: (limit: number) => void;
  lookedAt: number | null;
  nameOf: (agentId: string) => string;
  now: number;
  onOpen: (agentId: string) => void;
  onSelectIdea: (ideaId: string, tab?: "findings") => void;
  onRemove: (chat: FollowedUnavailable) => void;
}) {
  const log = useMessages(targets.slice(0, MAX_LOGS).map((t) => t.agent.id));
  const findings = useAllFindings(ideas);
  const record = useMemo(() => {
    const notes = mergeMessages((log.logs ?? []).map((l) => ({ to: nameOf(l.to), messages: l.messages })), nameOf);
    const found: LogRow[] = findings.map(({ idea, finding }, n) => ({
      key: `finding:${idea.id}:${finding.at}:${n}`, kind: "finding", who: idea.name, text: `Finding: ${finding.text}`, at: finding.at, ideaId: idea.id, state: null,
    }));
    if (rootFinding) found.push({ key: "finding:root", kind: "finding", who: "Main", text: `Finding: ${rootFinding.text}`, at: rootFinding.at, ideaId: null, state: null });
    return [
      ...messageRows(notes), ...found, ...decisionRows(needs, nameOf),
      ...lookRow(lookedAt),
    ].sort((a, b) => b.at - a.at);
  }, [log.logs, findings, rootFinding, needs, lookedAt]);
  const matching = filter && record.some((r) => r.kind === filter) ? record.filter((r) => r.kind === filter || r.kind === "look") : filter ? [] : record;
  const days = logDays(matching.slice(0, limit), null, now);
  return (
    <ScrollPane key={String(filter)} place={activityPlace(ws.id, filter)} role="region" aria-label="Activity">
      <div className="ov-chat-col is-top ov-activity">
        {!filter && rows.length > 0 && (
          <section>
            <h2>Active agents</h2>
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
        )}
        {log.failed && <p className="ov-quiet">Messages could not be loaded. Trying again soon.</p>}
        {days.map((day) => (
          <section key={day.label}>
            <h2>{day.label}</h2>
            <ul>{day.rows.map((row) => <LogItem key={row.key} row={row} onSelectIdea={onSelectIdea} />)}</ul>
          </section>
        ))}
        {days.length === 0 && log.logs !== null && <p className="ov-quiet">Nothing is recorded here yet.</p>}
        {matching.length > limit && <button type="button" className="ov-link" onClick={() => onLimit(limit + ROWS_SHOWN)}>Show earlier</button>}
        {!filter && lost.length > 0 && (
          <section className="ov-lost">
            <h2>Chats not found now</h2>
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
    </ScrollPane>
  );
}

/** A message opens in place, because it can be long. A finding or a proposal opens its Idea. */
export function LogItem({ row, onSelectIdea }: { row: LogRow; onSelectIdea: (ideaId: string, tab?: "findings") => void }) {
  const [open, setOpen] = useState(false);
  const content = (
    <>
      <time dateTime={new Date(row.at).toISOString()}>{timeOf(row.at)}</time>
      <span className="ov-log-who">{row.who}</span>
      <span className="ov-log-text"><PlainProse source={row.text} />{row.state && <small>{row.state}</small>}</span>
    </>
  );
  const act = row.ideaId !== null ? () => onSelectIdea(row.ideaId!, row.kind === "finding" ? "findings" : undefined)
    : row.kind === "look" ? null : () => setOpen(!open);
  return (
    <li className={open ? "is-open" : ""}>
      {act
        ? <button type="button" className="ov-log" aria-expanded={row.ideaId === null ? open : undefined} onClick={act}>{content}</button>
        : <div className="ov-log">{content}</div>}
    </li>
  );
}
