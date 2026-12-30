// Calls the Search & Triage page as a function, so that a test with its own hooks can drive the real controls.

import { isValidElement, type ReactElement, type ReactNode } from "react";
import { placeIndex } from "../shared/places.ts";
import type { Snapshot } from "../shared/types.ts";
import type { SearchTriageProps } from "../web/src/useSearchTriage.ts";
import type { Frame } from "../web/src/overview/Frame.tsx";
import { SearchPage } from "../web/src/overview/SearchPage.tsx";
import type { SideRow } from "../web/src/overview/SectionSide.tsx";

type Element = ReactElement<Record<string, unknown>>;
const FRAME: Frame = { width: 1440, narrow: false, split: true, sideOpen: true, toggleSide() {}, closeDrawer() {} };

export function SearchPageProbe(props: SearchTriageProps & { narrow?: boolean }): ReactNode {
  const { agents, workstreams, ideas, triage, now, flash, streamEpoch = 0, narrow = false } = props;
  return SearchPage({
    frame: { ...FRAME, narrow }, rail: null, banner: null, flash, streamEpoch, drafts: {},
    snapshot: { generatedAt: now, agents, workstreams, ideas, health: [], triage } as Snapshot,
    world: { agents, workstreams, ideas, places: placeIndex(agents, workstreams, ideas), triage, held: [], now },
    onPlace() {}, onDraft() {},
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
  // A chat without an agent has no name on the page, so its session ID stands for it here.
  return `${node.type === "li" && node.key ? `${node.key} ` : ""}${text(node.props.children as ReactNode)}`;
}

/** What the page says. A list in the sidebar reads as "All transcripts (2)". */
export const collectText = (tree: ReactNode): string =>
  [...sideRows(tree).map((r) => `${r.label} (${r.count ?? ""})`), text(tree)].join("\n");

export const sessionRow = (tree: ReactNode, sessionId: string): Element | null => find(tree, (el) => el.type === "li" && el.key === sessionId);

/** The mark in front of a session: "reply" is a finished turn that was not read, "work" a running one, "seen" neither. */
export const markOf = (row: Element | null): unknown => find(row, (el) => "glyph" in el.props)?.props.glyph;

/** "Main and agents only" is a button that stays pressed. */
export function setAllSessions(tree: ReactNode, all: boolean): void {
  const toggle = find(tree, (el) => el.type === "button" && el.props.className === "ov-toggle");
  if (!toggle) throw new Error("The page has no scope button");
  if (toggle.props["aria-pressed"] === all) (toggle.props.onClick as () => void)();
}

/** Looks at the list "Finished, unread", where chats are marked as read, and goes back to the whole list. */
export function finished(mounted: { readonly tree: ReactNode }): { ids: string[]; markAll: (() => void) | null } {
  const open = (key: string) => sideRows(mounted.tree).find((r) => r.key === key)!.onSelect();
  open("done");
  const ids: string[] = [];
  find(mounted.tree, (el) => {
    if (el.type === "li" && el.key) ids.push(el.key);
    return false;
  });
  const button = find(mounted.tree, (el) => el.type === "button" && el.props.children === "Mark all as read");
  open("all");
  return { ids, markAll: button && !button.props.disabled ? button.props.onClick as () => void : null };
}
