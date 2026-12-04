// Pure helpers for folding native subagents (codex-spawn, claude-subagent) on the Workstreams page.

import type { AgentView } from "../../shared/types.ts";
import type { TreeNode } from "../../shared/tree.ts";

export const SUBAGENT_FOLD_KEY = "am-following-subagents";
export const SHOW_SUBAGENTS_KEY = "am-following-show-subagents";

export function isNativeSubagent(a: AgentView): boolean {
  return a.parentSource === "codex-spawn" || a.parentSource === "claude-subagent";
}

export function isWorkingSubagent(a: AgentView): boolean {
  return a.status === "working";
}

export function hasWorkingDescendant(node: TreeNode): boolean {
  return node.children.some((c) => isWorkingSubagent(c.agent) || hasWorkingDescendant(c));
}

export interface FoldedChildren {
  /** Non-native children, plus working native subagents (or native subagents with a working descendant). */
  visible: TreeNode[];
  /** Non-working native subagents with no working descendants, folded behind "▸ N subagents". */
  folded: TreeNode[];
}

/**
 * Splits a parent node's direct children into always-visible children and folded native subagents.
 * Working subagents (and any ancestor leading to one) stay outside the fold with no duplicates.
 */
export function partitionSubagents(node: TreeNode): FoldedChildren {
  const visible: TreeNode[] = [];
  const folded: TreeNode[] = [];
  for (const child of node.children) {
    if (!isNativeSubagent(child.agent) || isWorkingSubagent(child.agent) || hasWorkingDescendant(child)) {
      visible.push(child);
    } else {
      folded.push(child);
    }
  }
  return { visible, folded };
}

export function subagentFoldLabel(count: number, expanded: boolean): string {
  const glyph = expanded ? "▾" : "▸";
  return `${glyph} ${count} subagent${count === 1 ? "" : "s"}`;
}
