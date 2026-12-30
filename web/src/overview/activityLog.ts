// The record of a workstream: messages, findings and decisions in one list. Pure, so it is unit-tested.

import { clock, type Need, type Note } from "./model.ts";

export type LogKind = "message" | "finding" | "decision";

export interface LogRow {
  key: string;
  kind: LogKind | "look";
  who: string;
  text: string;
  at: number;
  ideaId: string | null;
  state: string | null;
}

export interface LogDay {
  label: string;
  rows: LogRow[];
}

const PROPOSED: Record<string, (name: string) => string> = {
  new: (name) => `Proposed an agent, ${name}`,
  done: (name) => `Proposed closing ${name}`,
  dropped: (name) => `Proposed dropping ${name}`,
};

/** Who stopped or proposed something, and when, as far as the app still knows: answered proposals leave no record. */
export function decisionRows(needs: readonly Need[], nameOf: (id: string) => string): LogRow[] {
  return needs.flatMap((n): LogRow[] => {
    if (n.at === null) return [];
    const base = { key: n.id, kind: "decision" as const, at: n.at, state: null };
    if (n.kind === "agent") {
      const { agent, idea } = n;
      return [{ ...base, who: idea?.name ?? agent.title, ideaId: idea?.id ?? null, text: `Stopped for permission: ${agent.dispatch?.task ?? agent.task?.text ?? agent.title}` }];
    }
    if (n.kind === "idea") {
      const { idea } = n;
      return [{ ...base, who: idea.proposedBy ? nameOf(idea.proposedBy) : "An agent", ideaId: idea.id, text: (PROPOSED[idea.pending ?? "new"] ?? PROPOSED.new!)(idea.name) }];
    }
    if (n.kind === "link") return [{ ...base, who: n.link.proposedBy ? nameOf(n.link.proposedBy) : "An agent", ideaId: null, text: `Proposed a link between ${n.names[0]} and ${n.names[1]}` }];
    return [{ ...base, who: `${n.held.fromIdeaName} and ${n.held.toIdeaName}`, ideaId: null, text: `Exchange paused after they woke each other ${n.held.wakeCount} times` }];
  });
}

/** Where the last look ended, so that what is new stands above it. */
export const lookRow = (at: number | null): LogRow[] =>
  at === null ? [] : [{ key: "look", kind: "look", who: "You", text: "Last looked at this project", at, ideaId: null, state: null }];

export function messageRows(notes: readonly Note[]): LogRow[] {
  return notes.map((n) => ({ key: `message:${n.id}`, kind: "message", who: `${n.from} to ${n.to}`, text: n.text, at: n.at, ideaId: null, state: n.state }));
}

/** Newest first, by day. */
export function logDays(rows: readonly LogRow[], filter: LogKind | null, now: number): LogDay[] {
  const days: LogDay[] = [];
  for (const row of [...rows].sort((a, b) => b.at - a.at)) {
    if (filter && row.kind !== filter) continue;
    const day = clock(row.at, now);
    const label = /^\d\d:/.test(day) ? "Today" : day.split(",")[0]!;
    const last = days[days.length - 1];
    if (last?.label === label) last.rows.push(row);
    else days.push({ label, rows: [row] });
  }
  return days;
}

export const timeOf = (at: number): string => new Date(at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
