// Calls the page All sessions as a function, so that a test with its own hooks can drive the real controls.

import { isValidElement, type ReactElement, type ReactNode } from "react";
import { placeIndex } from "../shared/places.ts";
import type { AgentView, AttentionTriageSnapshot, IdeaView, Snapshot, WorkstreamView } from "../shared/types.ts";
import type { Frame } from "../web/src/overview/Frame.tsx";
import type { SideRow } from "../web/src/overview/SectionSide.tsx";
import { SessionsPage } from "../web/src/overview/SessionsPage.tsx";

type Element = ReactElement<Record<string, unknown>>;
const FRAME: Frame = { width: 1440, narrow: false, split: true, sideOpen: true, toggleSide() {}, closeDrawer() {} };

export interface SessionsProbeProps {
  workstreams: WorkstreamView[];
  ideas: IdeaView[];
  agents: AgentView[];
  triage?: AttentionTriageSnapshot;
  streamEpoch?: number;
  now: number;
  flash: (msg: string, bad?: boolean) => void;
  drafts?: Readonly<Record<string, string>>;
  onDraft?: (place: string, text: string | ((now: string) => string)) => void;
}

export function SessionsPageProbe(props: SessionsProbeProps): ReactNode {
  const { agents, workstreams, ideas, triage, now, flash, streamEpoch = 0, drafts = {}, onDraft = () => {} } = props;
  return SessionsPage({
    frame: FRAME, rail: null, banner: null, flash, streamEpoch, drafts, onDraft, notices: null, noticeOpen: false,
    snapshot: { generatedAt: now, agents, workstreams, ideas, health: [], triage } as Snapshot,
    world: { agents, workstreams, ideas, places: placeIndex(agents, workstreams, ideas), triage, held: [], now },
    onPlace() {}, onTimeline() {},
  });
}

const isElement = (node: ReactNode): node is Element => isValidElement(node);

export function find(node: ReactNode, wanted: (el: Element) => boolean): Element | null {
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = find(child, wanted);
      if (hit) return hit;
    }
    return null;
  }
  if (!isElement(node)) return null;
  return wanted(node) ? node : find(node.props.children as ReactNode, wanted);
}

/** The rows of the page's sidebar: the lists with their counts, then the projects. */
export function sideRows(tree: ReactNode): SideRow[] {
  const side = isElement(tree) ? tree.props.side as Element : null;
  return ((side?.props.groups ?? []) as { rows: SideRow[] }[]).flatMap((g) => g.rows);
}

function text(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(text).join("");
  if (!isElement(node)) return "";
  // The page shows only the start of a session ID, so the whole one is put in front of its row here.
  return `${node.props["data-session"] ? `${node.props["data-session"]} ` : ""}${text(node.props.children as ReactNode)}`;
}

/** What the page says. A list in the sidebar reads as "Transcripts only (2)". */
export const collectText = (tree: ReactNode): string =>
  [...sideRows(tree).map((r) => `${r.label} (${r.count ?? ""})`), text(tree)].join("\n");

export const sessionRow = (tree: ReactNode, sessionId: string): Element | null => find(tree, (el) => el.props["data-session"] === sessionId);

/** The mark in front of a session: "reply" is a finished turn that was not read, "work" a running one, "seen" neither. */
export const markOf = (row: Element | null): unknown => find(row, (el) => "glyph" in el.props)?.props.glyph;

/** The transcripts without a chat are read from the server only while they are listed. */
export function setAllSessions(tree: ReactNode, all: boolean): void {
  const rows = sideRows(tree), open = rows.find((r) => r.key === "records")!;
  if (open.current !== all) rows.find((r) => r.key === (all ? "records" : "now"))!.onSelect();
}

/** How many chats have an unread reply. */
export const unread = (tree: ReactNode): number => sideRows(tree).find((r) => r.key === "reply")?.count ?? 0;

/** Looks at the state "New reply", where chats are marked as read, and goes back to the list before it. */
export function finished(mounted: { readonly tree: ReactNode }): { ids: string[]; row: (id: string) => Element | null; markAll: (() => void) | null } {
  const toggle = () => sideRows(mounted.tree).find((r) => r.key === "reply")?.onSelect();
  if (unread(mounted.tree) === 0) return { ids: [], row: () => null, markAll: null };
  toggle();
  const tree = mounted.tree, ids: string[] = [];
  find(tree, (el) => {
    if (el.props["data-session"]) ids.push(el.props["data-session"] as string);
    return false;
  });
  const button = find(tree, (el) => el.type === "button" && el.props.children === "Mark all as read");
  toggle();
  return { ids, row: (id) => sessionRow(tree, id), markAll: button && !button.props.disabled ? button.props.onClick as () => void : null };
}

/** Opens the details of a session, where its transcript is. */
export function openDetails(tree: ReactNode, sessionId: string): void {
  const button = find(sessionRow(tree, sessionId), (el) => String(el.props.label ?? "").startsWith("Details of "));
  (button!.props.onClick as () => void)();
}
