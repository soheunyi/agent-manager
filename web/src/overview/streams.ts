// The workstream tabs: what each one says, their order, and which of them fit. Pure, so it is unit-tested.

import type { WorkstreamView } from "../../../shared/types.ts";
import type { Mark } from "./controls.tsx";
import { activeRows, agentGlyph, lastActive, latestFindings, needsOf, type World } from "./model.ts";
import type { FindingView } from "../../../shared/types.ts";

export interface StreamRow {
  id: string;
  name: string;
  mark: Mark | null;
  /** How many wait for the user. */
  needs: number;
  /** Why to look, or that there is no reason to. */
  note: string;
}

const DAY = 24 * 60 * 60_000;

/** "Quiet since Thursday". The time counts only today. */
export function quietSince(at: number | null, now: number): string {
  if (at === null) return "Quiet";
  const midnight = new Date(now).setHours(0, 0, 0, 0);
  const days = Math.round((midnight - new Date(at).setHours(0, 0, 0, 0)) / DAY);
  const when = days <= 0 ? new Date(at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })
    : days === 1 ? "yesterday"
    : days < 7 ? new Date(at).toLocaleDateString("en-GB", { weekday: "long" })
    : new Date(at).toLocaleDateString("en-GB", { day: "numeric", month: "long" });
  return `Quiet since ${when}`;
}

const needing = (n: number) => (n === 1 ? "1 needs you" : `${n} need you`);

/** `seen` is when the user last looked at it, or null for the one they are looking at now or have never opened. */
export function streamRow(ws: WorkstreamView, world: World, root: FindingView | null, seen: number | null): StreamRow {
  const { id, name } = ws;
  const needs = needsOf(ws, world).length;
  if (needs > 0) return { id, name, needs, mark: "need", note: needing(needs) };
  const main = world.agents.find((a) => a.id === ws.mainId && !a.stopped);
  const marks = [...activeRows(ws, world).map((r) => r.glyph), ...(main ? [agentGlyph(main, world)] : [])];
  const working = marks.filter((m) => m === "work").length;
  // Only the latest finding of each Idea is known here, so this counts Ideas and not findings.
  const fresh = seen === null ? 0 : latestFindings(world.ideas.filter((i) => i.workstreamId === id), root).filter((f) => f.at > seen).length;
  if (fresh > 0) {
    const news = fresh === 1 ? "New finding" : `New findings from ${fresh} agents`;
    return { id, name, needs, mark: "new", note: working > 0 ? `${news}, ${working} working` : news };
  }
  if (working > 0) return { id, name, needs, mark: "work", note: `${working} working` };
  const replies = marks.filter((m) => m === "reply").length;
  if (replies > 0) return { id, name, needs, mark: "reply", note: replies === 1 ? "New reply" : `${replies} new replies` };
  return { id, name, needs, mark: null, note: quietSince(lastActive(ws, world), world.now) };
}

/** The hub sends only names and paused exchanges until a workstream is opened. */
export const hubRow = (id: string, name: string, held: number): StreamRow =>
  held > 0 ? { id, name, needs: held, mark: "need", note: `${needing(held)}, on the home hub` } : { id, name, needs: 0, mark: null, note: "On the home hub" };

/** The user's order first. What it does not know yet comes after, as the server lists it. */
export function inOrder<T extends { id: string }>(streams: readonly T[], order: readonly string[]): T[] {
  const at = (s: T) => {
    const i = order.indexOf(s.id);
    return i < 0 ? order.length : i;
  };
  return [...streams].sort((a, b) => at(a) - at(b));
}

export function moved(ids: readonly string[], id: string, target: string, after: boolean): string[] {
  if (id === target) return [...ids];
  const rest = ids.filter((x) => x !== id);
  const at = rest.indexOf(target);
  return at < 0 ? [...ids] : [...rest.slice(0, at + (after ? 1 : 0)), id, ...rest.slice(at + (after ? 1 : 0))];
}

const OPEN_TAB = 300;
const TAB = 190;
const ACTIONS = 128;
const MORE = 112;

/** The open tab always shows. When it stands too far back, it takes the last place that fits. */
export function fitTabs<T extends { id: string }>(rows: readonly T[], currentId: string, width: number): { shown: T[]; more: T[] } {
  const room = width - OPEN_TAB - ACTIONS;
  if (TAB * (rows.length - 1) <= room) return { shown: [...rows], more: [] };
  const count = 1 + Math.max(0, Math.floor((room - MORE) / TAB));
  const shown = rows.slice(0, count);
  const current = rows.find((r) => r.id === currentId);
  if (current && !shown.includes(current)) shown[count - 1] = current;
  return { shown, more: rows.filter((r) => !shown.includes(r)) };
}

export function readOrder(raw: string): string[] {
  try {
    const ids = JSON.parse(raw) as unknown;
    return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}
