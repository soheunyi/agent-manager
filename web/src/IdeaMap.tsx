// The workstream is the root of its idea map. Each node opens its details and actions in IdeaPanel.

import "@xyflow/react/dist/style.css";
import {
  IDEA_MAP_MIN_HEIGHT,
  TREE_COLUMN_GAP,
  badgeRightPadding,
  branchOffsets,
  computeMapBounds,
  computeReadableOpenViewport,
  computeSelectionViewport,
  fitMinZoom,
  measureNodeBox,
  measureOverviewBox,
  overviewFit,
  overviewViewport,
  revealNode,
  stackLayout,
  visibleIdeas,
  type NodeBox,
  COLUMN_MIN_ZOOM,
  COMPACT_GAPS,
  OVERVIEW_GAPS,
  type OverviewShape,
  type TreeNodeBox,
  type Viewport,
  type ViewportRect,
} from "./ideaLayout.ts";
import { collabArcPath, eligibleCollabTargets, visibleCollabLinks } from "./ideaLinksLayout.ts";
import { Background, BaseEdge, ConnectionMode, Controls, EdgeLabelRenderer, Handle, Panel, Position, ReactFlow, type Edge, type EdgeProps, type Node as FlowNode, type NodeChange, type NodeProps, type ReactFlowInstance } from "@xyflow/react";
import { createPortal } from "react-dom";
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type RefObject } from "react";
import type { CanvasNote, CanvasPoint, IdeaCanvas } from "../../shared/ideaCanvas.ts";
import { CanvasCtx, ConnectDots, ConnectionEdge, DRAFT_ID, NOTE_MIN_HEIGHT, NOTE_WIDTH, NoteCard, type CanvasActions, type NoteNodeData } from "./CanvasCards.tsx";
import { branchExits, branchLine, facingLine, freeSpot, placeIdeas, rectOf, tidyPositions, turnBranch, withDescendants, type Line, type Rect } from "./canvasLayout.ts";
import { CanvasSync } from "./canvasSync.ts";
import { IDEA_STATUSES, type AgentView, type AttentionTriageSnapshot, type FindingView, type IdeaDetail, type IdeaLinkStatus, type IdeaLinkView, type IdeaView, type MessageView, type PeerEdgeCountSummary, type PeerHeldSummaryView, type WorkstreamView } from "../../shared/types.ts";
import { isHiddenHelper } from "../../shared/following.ts";
import { resolveExplicitTranscriptSession } from "../../shared/triage.ts";
import { resolveAgentDot } from "../../shared/statusDot.ts";

import { MainPicker } from "./MainPicker.tsx";
import { approveIdeaLink, continueHeldPeerRow, createIdea, createIdeaLink, deleteIdea, deleteIdeaLink, getIdea, ideaFindings, listMessages, loadIdeaCanvas, markTriageRead, openAgent, patchAgent, patchIdea, patchWorkstream, resolveIdea, revokeIdeaLink, saveIdeaCanvas } from "./api.ts";
import { StatusDot } from "./StatusDot.tsx";
import { ago } from "./format.ts";
import { APP_SOURCES, eligibleThreadCandidates, formatThreadOption } from "./threadCandidates.ts";
import { useStored } from "./useStored.ts";
import { resolveInspectorMode, type InspectorMode } from "./shellLayout.ts";
import { EdgeActivity } from "./EdgeActivity.tsx";
import { TodoMemo } from "./TodoMemo.tsx";
import { GlyphMark, IconButton, ToolButton, ToolGroup } from "./overview/controls.tsx";
import type { Glyph } from "./overview/model.ts";

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

function motionDuration(): number {
  const reduced = typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  return reduced ? 0 : 200;
}

function viewportMoved(a: Viewport | null, b: Viewport): boolean {
  return !a || Math.abs(b.x - a.x) > 1 || Math.abs(b.y - a.y) > 1 || Math.abs(b.zoom - a.zoom) > 0.002;
}

const SHOW_DONE_KEY = "am-ideas-show-done";

type Flash = (text: string, bad?: boolean) => void;

/** One map node: an idea, or the workstream root (idea null, id = workstream ID). */
interface MapNode {
  id: string;
  name: string;
  idea: IdeaView | null;
  parentId: string | null;
}

const PENDING_LABEL: Record<string, string> = { new: "new agent", done: "mark done", dropped: "drop" };

/**
 * Rejecting a proposed new idea deletes it with its reason and plan, so ask first. Rejecting a proposed
 * "done" or "dropped" only keeps the idea as it is, so it needs no question.
 */
export function confirmReject(idea: IdeaView): boolean {
  if (idea.pending !== "new") return true;
  return window.confirm(
    `Reject the proposed agent "${idea.name}"?\n\nIt is deleted with its saved reason and plan. This cannot be undone.`,
  );
}

/** What the workstream overview writes on each idea's card. */
export interface OverviewCard {
  glyph: Glyph | null;
  /** When its chat or a worker was last active, or why that is not known. Null leaves the name alone on the card. */
  line: string | null;
  /** Shown even where cards have names only. */
  short?: string | null;
}
export interface OverviewMap {
  cards: ReadonlyMap<string, OverviewCard>;
  /** The page's right panel, where the inspector opens. Null while the panel is closed, or when the page has none. */
  inspectorHost: HTMLElement | null;
  expanded: boolean;
  onExpandedChange: (next: boolean) => void;
  /** Shown before the title in full view, where the map stands in for the page. */
  lead?: ReactNode;
  /**
   * The map fills a column beside a conversation. Until it is expanded it shows names only, and nothing can be moved.
   * With `fixed` it has no other view: everything can be done where it stands.
   */
  column?: { title: ReactNode; tools: ReactNode; fixed?: boolean };
  /** Adds an Idea in place of the map's own form. */
  onAdd?: () => void;
  /** The card of an Idea that is being named. It is on the map but not saved. */
  naming?: { id: string; onSave: (name: string, done: "enter" | "blur") => Promise<unknown>; onCancel: () => void } | null;
  /** The panel also shows the links with other agents. */
  links?: boolean;
}

export interface IdeaMapProps {
  /** Draws the map as part of the workstream overview, without its own header, badges or panel. */
  overview?: OverviewMap;
  /** Mounted nodes use the hub inspector, never local role, pane or dispatch controls. */
  hubInspector?: (id: string) => ReactNode;
  ws: WorkstreamView;
  ideas: IdeaView[];
  /** Canonical undirected collab links for this workstream (rendered as overlays outside Dagre's parent tree). */
  ideaLinks?: IdeaLinkView[];
  rootFinding: { text: string; at: number; by: string } | null;
  /** Agents of this workstream (threads and everything below them). */
  members: AgentView[];
  allAgents: AgentView[];
  /** All workstreams, so no workstream's coordinator is offered as a thread. */
  workstreams?: WorkstreamView[];
  triage?: AttentionTriageSnapshot;
  now: number;
  flash: Flash;
  renderOpen: (agent: AgentView) => ReactNode;
  /** Optional controlled selection (used by Atlas 3-column shell left rail & narrow-screen surface manager). */
  selectedNodeId?: string | null;
  onSelectNode?: (id: string | null) => void;
  /** Workstream todo revision for live cross-tab refresh of the panel sticky note. */
  todoRevision?: string | null;
  /** Lightweight per-workstream M5b/M5c peer mailbox counts (never includes message bodies). */
  peerEdgeCount?: PeerEdgeCountSummary | null;
  /** Currently held M5c auto-wake exchanges for this workstream (metadata only, no message bodies). */
  peerHeldExchanges?: PeerHeldSummaryView[];
}

/** Map nodes: the root, then every idea (an idea whose parent is unknown hangs under the root). */
function mapNodes(ws: WorkstreamView, ideas: IdeaView[]): MapNode[] {
  const ids = new Set(ideas.map((i) => i.id));
  return [
    { id: ws.id, name: ws.name, idea: null, parentId: null },
    ...ideas.map((i) => ({ id: i.id, name: i.name, idea: i, parentId: i.parentId && ids.has(i.parentId) ? i.parentId : ws.id })),
  ];
}

/**
 * The idea's one agent: the thread you talk to about it (desktop app or user-linked herdr agent).
 * The root's agent is the workstream's Main. Executors and the coordinator are never idea agents.
 */
function ideaAgent(node: MapNode, ws: WorkstreamView, agents: AgentView[]): AgentView | null {
  if (!node.idea) return agents.find((a) => a.id === ws.mainId) ?? null;
  const linked = agents.filter(
    (a) => a.ideaId === node.id && a.role !== "executor" && a.role !== "coordinator" && !isHiddenHelper(a),
  );
  return (
    linked.find((a) => a.id && ws.threadIds.includes(a.id)) ??
    linked.find((a) => APP_SOURCES.has(a.source)) ??
    linked[0] ??
    null
  );
}

/** Who wrote a finding: "you", an agent's title, or the raw ID. */
function byName(by: string, agents: AgentView[]): string {
  if (by === "user") return "you";
  return agents.find((a) => a.id === by)?.title ?? by.slice(0, 8);
}

interface MapContext {
  props: IdeaMapProps;
  nodes: readonly MapNode[];
  /** Cards show only names. */
  names: boolean;
  open: string | null;
  toggleNode: (id: string) => void;
  selectNode: (id: string | null) => void;
  openEdgeActivity: (edgeKey?: string | null) => void;
  continuingHeldId: string | null;
  continueHeld: (held: PeerHeldSummaryView) => void;
  run: (p: Promise<unknown>, ok: string) => void;
}
const Ctx = createContext<MapContext | null>(null);

const BRANCH_COLOR_COUNT = 8;

/** Compute each node's tree depth and inherited level-1 branch color index in BFS order. */
function computeTreeMeta(nodes: readonly MapNode[]): {
  depths: Map<string, number>;
  branches: Map<string, number>;
} {
  const depths = new Map<string, number>();
  const branches = new Map<string, number>();
  const root = nodes.find((n) => n.parentId === null);
  if (!root) return { depths, branches };

  const children = new Map<string, string[]>();
  for (const node of nodes) {
    if (node.parentId === null) continue;
    const list = children.get(node.parentId) ?? [];
    list.push(node.id);
    children.set(node.parentId, list);
  }

  depths.set(root.id, 0);
  const queue = [root.id];
  let level1Index = 0;
  for (const id of queue) {
    const depth = depths.get(id)!;
    for (const childId of children.get(id) ?? []) {
      if (depths.has(childId)) continue;
      depths.set(childId, depth + 1);
      branches.set(childId, depth === 0 ? level1Index++ % BRANCH_COLOR_COUNT : branches.get(id)!);
      queue.push(childId);
    }
  }
  return { depths, branches };
}

type IdeaNodeData = { node: MapNode; depth: number; branchIndex: number | null };

function basePaddingRight(depth: number): number {
  return depth === 0 ? 20 : depth === 1 ? 14 : 12;
}

function IdeaBox({ data: { node, depth, branchIndex } }: NodeProps<FlowNode<IdeaNodeData>>) {
  const { props, open, toggleNode } = useContext(Ctx)!;
  const movable = useContext(CanvasCtx)?.editable ?? false;
  const idea = node.idea;
  const agent = ideaAgent(node, props.ws, props.allAgents);
  const selected = open === node.id;
  if (props.overview?.naming?.id === node.id) return <NamingNode naming={props.overview.naming} />;
  if (props.overview) return <OverviewNode node={node} depth={depth} />;
  const classes = [
    "idea-node", !movable && "nodrag nopan", `depth-${Math.min(depth, 2)}`, `i-${idea?.status ?? "root"}`,
    idea?.pending && "pending", selected && "selected",
  ].filter(Boolean).join(" ");
  const label = [
    node.name, idea?.status, idea?.pending && `Pending: ${PENDING_LABEL[idea.pending]}`,
    agent ? `${agent.title}, ${agent.status}` : props.hubInspector ? "hub map" : "no thread yet",
    agent?.queued ? `${agent.queued} queued` : null,
  ].filter(Boolean).join(", ");
  const baseRight = basePaddingRight(depth);
  const rightPad = badgeRightPadding(
    { pending: Boolean(idea?.pending), hasThread: Boolean(agent), queued: agent?.queued },
    baseRight,
  );
  const buttonStyle: CSSProperties = {
    ...(branchIndex !== null ? { "--branch-color": `var(--branch-${branchIndex})` } : {}),
    ...(rightPad > baseRight ? { paddingRight: rightPad } : {}),
  };

  return (
    <>
      <Handle type="target" position={Position.Left} isConnectable={false} />
      <button
        type="button"
        className={classes}
        style={buttonStyle}
        aria-label={label}
        aria-expanded={selected}
        title={idea?.description ? `${node.name}\n${idea.description}` : node.name}
        onClick={(e) => {
          // With a modifier the click only adds the card to the selection, or takes it out.
          if (movable && (e.shiftKey || e.metaKey || e.ctrlKey)) return;
          toggleNode(node.id);
        }}
      >
        {branchIndex !== null && <span className="idea-branch-dot" aria-hidden="true" />}
        <span className="idea-name">{node.name}</span>
        {(idea?.pending || agent) && (
          <span className="idea-badges">
            {idea?.pending && <span className="idea-pending pill p-blocked" title={`Pending: ${PENDING_LABEL[idea.pending]}`}>?</span>}
            {!!agent?.queued && <span className="idea-queued pill p-queued" title={`${agent.queued} messages waiting`}>{agent.queued}</span>}
            {agent && (
              <StatusDot
                className="idea-thread"
                dot={resolveAgentDot(agent, props.triage, props.workstreams ?? [props.ws], props.now)}
              />
            )}
          </span>
        )}
      </button>
      <Handle type="source" position={Position.Right} isConnectable={false} />
      <ConnectDots />
    </>
  );
}

const isCompact = (overview: OverviewMap | undefined): boolean => Boolean(overview?.column) && !overview!.column!.fixed && !overview!.expanded;

function overviewShape(node: MapNode, nodes: readonly MapNode[], depth: number, card: OverviewCard | undefined, names: boolean): OverviewShape {
  if (!node.idea) return "root";
  if (names) return "name";
  if (nodes.some((n) => n.parentId === node.id)) return "label";
  return depth > 1 || card?.line ? "card" : "label";
}

/** The card of a new Idea while it is named. Return saves and opens it, a click elsewhere only saves it, Escape takes it away. */
function NamingNode({ naming }: { naming: NonNullable<OverviewMap["naming"]> }) {
  const [name, setName] = useState("");
  const busy = useRef(false);
  const field = useRef<HTMLInputElement | null>(null);
  // The map brings the card into sight by itself. The browser would scroll the wrong box.
  useEffect(() => field.current?.focus({ preventScroll: true }), []);
  const save = (done: "enter" | "blur") => {
    if (busy.current) return;
    if (!name.trim()) return naming.onCancel();
    busy.current = true;
    void naming.onSave(name.trim(), done).finally(() => { busy.current = false; });
  };
  return (
    <>
      <Handle type="target" position={Position.Left} isConnectable={false} />
      <input ref={field} className="ov-node ov-node-naming nodrag nopan" value={name} maxLength={120} placeholder="Name the new agent" aria-label="Name the new agent"
        onChange={(e) => setName(e.target.value)}
        onBlur={() => save("blur")}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === "Enter") save("enter");
          else if (e.key === "Escape") {
            e.nativeEvent.stopImmediatePropagation();
            busy.current = true; // the blur that follows must not save
            naming.onCancel();
          }
        }} />
      <Handle type="source" position={Position.Right} isConnectable={false} />
    </>
  );
}

function OverviewNode({ node, depth }: { node: MapNode; depth: number }) {
  const { props, nodes, names, open, toggleNode } = useContext(Ctx)!;
  const movable = useContext(CanvasCtx)?.editable ?? false;
  const { idea } = node;
  const card = props.overview!.cards.get(node.id);
  const shape = overviewShape(node, nodes, depth, card, names);
  const finished = idea?.status === "done" || idea?.status === "dropped";
  const classes = [
    "ov-node", `is-${shape}`, depth > 1 ? "is-deep" : "is-top", !movable && "nodrag nopan",
    open === node.id && "selected", idea?.pending === "new" && "is-new", finished && "is-finished",
  ].filter(Boolean).join(" ");
  return (
    <>
      <Handle type="target" position={Position.Left} isConnectable={false} />
      <button
        type="button"
        className={classes}
        aria-expanded={open === node.id}
        title={idea?.description ? `${node.name}\n${idea.description}` : node.name}
        onClick={(e) => {
          if (movable && (e.shiftKey || e.metaKey || e.ctrlKey)) return;
          toggleNode(node.id);
        }}
      >
        <span className="ov-node-text">
          <span className="ov-node-name">{idea ? node.name : "Main"}</span>
          {shape === "name" && card?.short && <span className="ov-node-line">{card.short}</span>}
          {shape === "card" && <span className="ov-node-line">{card?.line ?? "Not started"}</span>}
        </span>
        <GlyphMark glyph={card?.glyph ?? null} />
      </button>
      <Handle type="source" position={Position.Right} isConnectable={false} />
      <ConnectDots />
    </>
  );
}

function EdgeHeldControl({ x, y, held }: { x: number; y: number; held: readonly PeerHeldSummaryView[] }) {
  const ctx = useContext(Ctx);
  if (!ctx || held.length === 0) return null;
  const first = held[0]!;
  const targetAgentTitle = ctx.props.allAgents.find((a) => a.id === first.toAgentId)?.title ?? null;
  const destLabel = targetAgentTitle ? `${first.toIdeaName} (${targetAgentTitle})` : first.toIdeaName;
  const busy = ctx.continuingHeldId === first.id;
  return (
    <EdgeLabelRenderer>
      <div
        className="edge-held-pill-card nodrag nopan"
        style={{
          position: "absolute",
          transform: `translate(-50%, -50%) translate(${x}px, ${y}px)`,
          pointerEvents: "all",
        }}
        role="group"
        aria-label={`Paused peer auto-wake to ${first.toIdeaName}`}
        onClick={(e) => e.stopPropagation()}
      >
        <span className="edge-held-card-status">
          Paused · {first.wakeLimit}-wake limit reached
        </span>
        <span className="edge-held-card-dest" title={`Held destination: ${destLabel} · rev ${first.pausedRevision}`}>
          → {first.toIdeaName}
          {held.length > 1 ? ` (+${held.length - 1})` : ""}
        </span>
        <span className="edge-held-card-actions">
          <button
            type="button"
            className="edge-held-continue-btn"
            disabled={Boolean(ctx.continuingHeldId)}
            title={`Release this held exchange to ${destLabel} once (rev ${first.pausedRevision})`}
            onClick={() => ctx.continueHeld(first)}
          >
            {busy ? "Continuing…" : "Continue"}
          </button>
          <button
            type="button"
            className="edge-held-inspect-btn"
            title="Inspect held peer exchange in Edge Activity"
            onClick={() => ctx.openEdgeActivity(first.edgeKey)}
          >
            Inspect
          </button>
        </span>
      </div>
    </EdgeLabelRenderer>
  );
}

type TreeEdgeData = {
  offsetY?: number;
  /** Set once cards are placed freely, when a child can sit on any side of its parent. */
  line?: Line;
  /** One plain curve from the middle of the parent. */
  plain?: boolean;
  held?: PeerHeldSummaryView[];
};

function TreeEdge({ id, sourceX, sourceY, targetX, targetY, data, style }: EdgeProps<Edge<TreeEdgeData>>) {
  const y = sourceY + (data?.offsetY ?? 0);
  // Bend only inside the clear column gap. All siblings use the same control x coordinates,
  // so their top-to-bottom order is preserved across the entire curve.
  const start = Math.max(sourceX, targetX - TREE_COLUMN_GAP) + 6;
  const end = targetX - 18;
  const mid = (start + end) / 2;
  const half = (sourceX + targetX) / 2;
  const path = data?.line?.path ?? (data?.plain ? `M ${sourceX} ${sourceY} C ${half} ${sourceY}, ${half} ${targetY}, ${targetX} ${targetY}` : `M ${sourceX} ${y} H ${start} C ${mid} ${y}, ${mid} ${targetY}, ${end} ${targetY} H ${targetX}`);
  const held = data?.held ?? [];
  const edgeStyle = held.length > 0
    ? { ...style, stroke: "var(--blocked, #c47a1a)", strokeWidth: 2.25, strokeDasharray: "5 3" }
    : style;
  return (
    <>
      <BaseEdge id={id} path={path} style={edgeStyle} />
      {held.length > 0 && <EdgeHeldControl x={data?.line?.x ?? mid} y={data?.line?.y ?? (y + targetY) / 2} held={held} />}
    </>
  );
}

type CollabEdgeData = {
  path: string;
  labelX: number;
  labelY: number;
  status: IdeaLinkStatus;
  held?: PeerHeldSummaryView[];
};

function CollabEdge({ id, data, style }: EdgeProps<Edge<CollabEdgeData>>) {
  if (!data?.path) return null;
  const held = data.held ?? [];
  const edgeStyle = held.length > 0
    ? { ...style, stroke: "var(--blocked, #c47a1a)", strokeWidth: 2.25, strokeDasharray: "5 3" }
    : style;
  return (
    <>
      <g className={`collab-edge collab-${data.status} ${held.length > 0 ? "is-held" : ""}`} data-collab-status={data.status}>
        <BaseEdge id={id} path={data.path} style={edgeStyle} />
        {data.status === "proposed" && held.length === 0 && (
          <g transform={`translate(${data.labelX}, ${data.labelY})`} aria-label="Proposed collab link">
            <circle r={9} className="collab-badge-bg" />
            <text textAnchor="middle" dominantBaseline="central" className="collab-badge-text">?</text>
          </g>
        )}
      </g>
      {held.length > 0 && <EdgeHeldControl x={data.labelX} y={data.labelY} held={held} />}
    </>
  );
}

const EDGE_TYPES = { tree: TreeEdge, collab: CollabEdge, connection: ConnectionEdge };
const NODE_TYPES = { idea: IdeaBox, note: NoteCard };

type MapFlowNode = FlowNode<IdeaNodeData | NoteNodeData>;

/** A map with anything on it needs room to spread out. */
const FREE_MAP_MIN_HEIGHT = 520;
/** Screen pixels a pointer may travel and still count as a click. */
const CLICK_SLACK = 4;
const NUDGE: Record<string, CanvasPoint> = {
  ArrowLeft: { x: -10, y: 0 },
  ArrowRight: { x: 10, y: 0 },
  ArrowUp: { x: 0, y: -10 },
  ArrowDown: { x: 0, y: 10 },
};

const roundAll = (points: ReadonlyMap<string, CanvasPoint>): Record<string, CanvasPoint> =>
  Object.fromEntries([...points].map(([id, { x, y }]) => [id, { x: Math.round(x), y: Math.round(y) }]));

const isTyping = (target: EventTarget) => target instanceof Element && target.closest("input, textarea, select") !== null;

/**
 * Saved places are top-left corners, and the overview draws the root much narrower than the other layout does.
 * Moving its corner keeps its right edge, where the branches start, in one place in both.
 */
function shiftRoot(canvas: IdeaCanvas, rootId: string, dx: number): IdeaCanvas {
  const root = canvas.positions[rootId];
  return root && dx !== 0 ? { ...canvas, positions: { ...canvas.positions, [rootId]: { ...root, x: root.x + dx } } } : canvas;
}

/** One canvas per workstream. The hub's map has no local canvas and keeps the automatic tree. */
function useCanvas(wsId: string, enabled: boolean, flash: Flash, rootShift: number) {
  const flashRef = useRef(flash);
  flashRef.current = flash;
  const sync = useMemo(
    () => new CanvasSync({
      load: () => (enabled ? loadIdeaCanvas(wsId) : Promise.reject(new Error("no canvas"))),
      save: (body) => saveIdeaCanvas(wsId, body),
      onError: (message) => flashRef.current(message, true),
    }),
    [wsId, enabled],
  );
  useEffect(() => {
    const refresh = () => void sync.refresh();
    refresh();
    if (!enabled) return;
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [sync, enabled]);
  const state = useSyncExternalStore(sync.subscribe, sync.getState, sync.getState);
  const canvas = useMemo(() => shiftRoot(state.canvas, wsId, rootShift), [state.canvas, wsId, rootShift]);
  const edit = (apply: (c: IdeaCanvas) => IdeaCanvas) =>
    sync.edit((saved) => {
      const shown = shiftRoot(saved, wsId, rootShift);
      const next = apply(shown);
      return next === shown ? saved : shiftRoot(next, wsId, -rootShift);
    });
  return { sync, ...state, canvas, edit };
}

export function IdeaMap(props: IdeaMapProps) {
  const { ws, ideas, flash, overview } = props;
  const compact = isCompact(overview);
  const column = overview?.column;
  const fixed = column?.fixed === true;
  const margin = column ? 24 : 32;
  const smallest = fixed ? COLUMN_MIN_ZOOM : undefined;
  const [fontsReady, setFontsReady] = useState(0);
  useEffect(() => {
    if (typeof document === "undefined" || !("fonts" in document)) return;
    let active = true;
    void document.fonts.ready.then(() => {
      if (active) setFontsReady((n) => n + 1);
    });
    return () => { active = false; };
  }, []);
  const [showDone, setShowDone] = useStored<boolean>(SHOW_DONE_KEY, false, (v): v is boolean => typeof v === "boolean");
  const shownIdeas = useMemo(() => visibleIdeas(ideas, showDone), [ideas, showDone]);
  const hiddenDone = showDone ? 0 : ideas.length - shownIdeas.length;
  // Live updates arrive every few seconds with new arrays; rebuild the map only when the visible ideas change.
  const ideasKey = JSON.stringify([ws.id, ws.name, shownIdeas]);
  const nodes = useMemo(() => mapNodes(ws, shownIdeas), [ideasKey]);
  const { depths, branches } = useMemo(() => computeTreeMeta(nodes), [nodes]);
  const rootShift = useMemo(
    () => (overview ? Math.round(measureNodeBox(ws.name, 0).width - measureOverviewBox(ws.name, "root", 0, false).width) : 0),
    [Boolean(overview), ws.name, fontsReady],
  );
  const { sync, edit, canvas, status: canvasStatus, canUndo } = useCanvas(ws.id, !props.hubInspector, flash, rootShift);
  const editable = canvasStatus === "ready" && !compact;
  /** Once anything is placed or written, ideas stop rearranging themselves around it. */
  const free = Object.keys(canvas.positions).length + canvas.notes.length + canvas.connections.length > 0;
  /** A map that was arranged by hand keeps the cards it was arranged with, or they would lie over each other. */
  const names = compact && !free;
  const treeShape = useMemo(() => overview ? (nodes: readonly TreeNodeBox[]) => stackLayout(nodes, names ? COMPACT_GAPS : OVERVIEW_GAPS) : undefined, [Boolean(overview), names]);
  const layoutKey = JSON.stringify([
    fontsReady,
    nodes.map((n) => {
      const depth = depths.get(n.id) ?? 0;
      const baseRight = basePaddingRight(depth);
      const agent = ideaAgent(n, ws, props.allAgents);
      const rightPad = badgeRightPadding(
        { pending: Boolean(n.idea?.pending), hasThread: Boolean(agent), queued: agent?.queued },
        baseRight,
      );
      if (overview) {
        const card = overview.cards.get(n.id);
        return [n.id, n.parentId, n.name, overviewShape(n, nodes, depth, card, names), Boolean(card?.glyph), Boolean(card?.short)] as const;
      }
      return [n.id, n.parentId, n.name, Math.max(0, rightPad - baseRight)] as const;
    }),
  ]);
  const [measured, setMeasured] = useState<ReadonlyMap<string, NodeBox>>(new Map());
  const noteBox = (id: string): NodeBox => ({ width: NOTE_WIDTH, height: measured.get(id)?.height ?? NOTE_MIN_HEIGHT });
  /** Live corners of the cards being dragged. */
  const [drag, setDrag] = useState<ReadonlyMap<string, CanvasPoint> | null>(null);
  const boxes = useMemo(() => {
    const boxes = new Map<string, NodeBox>();
    for (const node of nodes) {
      const depth = depths.get(node.id) ?? 0;
      if (overview) {
        const card = overview.cards.get(node.id);
        boxes.set(node.id, measureOverviewBox(node.name, overviewShape(node, nodes, depth, card, names), depth, Boolean(card?.glyph), Boolean(card?.short)));
        continue;
      }
      const baseRight = basePaddingRight(depth);
      const agent = ideaAgent(node, ws, props.allAgents);
      const rightPad = badgeRightPadding(
        { pending: Boolean(node.idea?.pending), hasThread: Boolean(agent), queued: agent?.queued },
        baseRight,
      );
      boxes.set(node.id, measureNodeBox(node.name, depth, Math.max(0, rightPad - baseRight)));
    }
    return boxes;
  }, [layoutKey]);
  const treeNodes = useMemo(() => nodes.map((n) => ({ id: n.id, parentId: n.parentId, ...boxes.get(n.id)! })), [boxes]);
  const placed = useMemo(
    () => placeIdeas(treeNodes, canvas.positions, canvas.notes.map((n) => rectOf(n, noteBox(n.id))), treeShape),
    [treeNodes, canvas, measured, treeShape],
  );
  const positions = useMemo(() => {
    const center = (id: string, at: CanvasPoint) => {
      const box = boxes.get(id)!;
      return { x: at.x + box.width / 2, y: at.y + box.height / 2 };
    };
    return new Map([...placed].map(([id, at]) => [id, center(id, drag?.get(id) ?? at)]));
  }, [placed, drag, boxes]);
  // Measured without the drag, so the map keeps its height and zoom limits until the card is dropped.
  const bounds = useMemo(() => {
    const cards = new Map<string, NodeBox>(boxes);
    const centers = new Map<string, CanvasPoint>();
    const add = (id: string, at: CanvasPoint) => {
      const box = cards.get(id)!;
      centers.set(id, { x: at.x + box.width / 2, y: at.y + box.height / 2 });
    };
    for (const [id, at] of placed) add(id, at);
    for (const note of canvas.notes) {
      cards.set(note.id, noteBox(note.id));
      add(note.id, note);
    }
    return computeMapBounds(centers, cards);
  }, [placed, boxes, canvas, measured]);
  const [pickedIds, setPicked] = useState<ReadonlySet<string>>(new Set());
  /** React Flow does not report a removed card as deselected, so only cards still on the map count. */
  const picked: ReadonlySet<string> = useMemo(() => {
    const noteIds = new Set(canvas.notes.map((n) => n.id));
    return new Set([...pickedIds].filter((id) => noteIds.has(id) || boxes.has(id)));
  }, [pickedIds, canvas, boxes]);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftNote, setDraftNote] = useState<{ at: CanvasPoint; from: string | null } | null>(null);
  const shownNotes: CanvasNote[] = useMemo(() => {
    const notes = canvas.notes.map((n) => ({ ...n, ...drag?.get(n.id) }));
    return draftNote ? [...notes, { id: DRAFT_ID, ...draftNote.at, text: "", color: "" }] : notes;
  }, [canvas.notes, drag, draftNote]);
  /** The live rectangle of any card on the map. */
  const cardRect = (id: string): Rect | null => {
    const center = positions.get(id);
    const box = boxes.get(id);
    if (center && box) return { x: center.x - box.width / 2, y: center.y - box.height / 2, ...box };
    const note = shownNotes.find((n) => n.id === id);
    return note ? rectOf(note, noteBox(id)) : null;
  };
  const ideaNodes: FlowNode<IdeaNodeData>[] = useMemo(() => nodes.map((node) => {
    const { x, y } = positions.get(node.id)!;
    const depth = depths.get(node.id) ?? 0;
    const { width, height } = boxes.get(node.id)!;
    return {
      id: node.id, type: "idea", position: { x: x - width / 2, y: y - height / 2 },
      width, height, data: { node, depth, branchIndex: branches.get(node.id) ?? null },
    };
  }), [nodes, positions, boxes, branches, depths]);
  const flowNodes: MapFlowNode[] = useMemo(() => {
    const noteNodes: FlowNode<NoteNodeData>[] = shownNotes.map((note) => ({
      id: note.id, type: "note", position: { x: note.x, y: note.y }, data: { note },
      initialWidth: NOTE_WIDTH, initialHeight: NOTE_MIN_HEIGHT, draggable: note.id !== editingId && note.id !== DRAFT_ID,
    }));
    // React Flow drops a card's lines for a moment when a new node object arrives without its measured size.
    return [...ideaNodes, ...noteNodes].map((n) => ({ ...n, measured: measured.get(n.id), selected: picked.has(n.id) }));
  }, [ideaNodes, shownNotes, measured, picked, editingId]);
  const wsHeld = useMemo(
    () => (props.peerHeldExchanges ?? []).filter((h) => h.workstreamId === ws.id),
    [props.peerHeldExchanges, ws.id],
  );
  const heldByEdge = useMemo(() => {
    const map = new Map<string, PeerHeldSummaryView[]>();
    for (const h of wsHeld) {
      const list = map.get(h.edgeKey) ?? [];
      list.push(h);
      map.set(h.edgeKey, list);
    }
    return map;
  }, [wsHeld]);
  const offsets = useMemo(() => {
    if (!free && !drag) return branchOffsets(nodes, positions, boxes);
    return branchExits(nodes, new Map(nodes.map((n) => [n.id, cardRect(n.id)!])));
  }, [nodes, positions, boxes, free, drag]);
  const treeEdges: Edge[] = useMemo(() => nodes.flatMap((node) => {
    if (node.parentId === null) return [];
    const color = `var(--branch-${branches.get(node.id) ?? 0})`;
    const done = node.idea?.status === "done" || node.idea?.status === "dropped";
    const edgeKey = canonicalEdgeKeyClient(node.parentId, node.id);
    // The overview lists paused exchanges under "Needs you".
    const held = overview ? undefined : heldByEdge.get(edgeKey);
    return [{
      id: `${node.parentId}->${node.id}`, source: node.parentId, target: node.id,
      type: "tree",
      data: {
        offsetY: offsets.get(node.id),
        ...(free || drag ? { line: branchLine(cardRect(node.parentId)!, cardRect(node.id)!, offsets.get(node.id)) } : {}),
        ...(held ? { held } : {}),
        plain: Boolean(overview),
      },
      className: node.idea?.pending ? "pending" : "",
      style: overview ? { stroke: "var(--ov-line-strong)", strokeWidth: 1.25 } : { stroke: done ? `color-mix(in srgb, ${color} 48%, var(--map-bg))` : color, strokeWidth: 1.75 },
    }];
  }), [nodes, branches, offsets, heldByEdge, positions, free, drag, Boolean(overview)]);
  const wsLinks = useMemo(() => (props.ideaLinks ?? []).filter((l) => l.workstreamId === ws.id), [props.ideaLinks, ws.id]);
  const collabEdges: Edge[] = useMemo(() => {
    if (overview) return [];
    const visibleIds = new Set(nodes.map((n) => n.id));
    const shownLinks = visibleCollabLinks(wsLinks, ws.id, visibleIds);
    return shownLinks.flatMap((link, idx) => {
      const posA = positions.get(link.ideaAId);
      const boxA = boxes.get(link.ideaAId);
      const posB = positions.get(link.ideaBId);
      const boxB = boxes.get(link.ideaBId);
      if (!posA || !boxA || !posB || !boxB) return [];
      const arc = collabArcPath(posA, boxA, posB, boxB, idx);
      const isProposed = link.status === "proposed";
      const edgeKey = canonicalEdgeKeyClient(link.ideaAId, link.ideaBId);
      const held = heldByEdge.get(edgeKey);
      return [{
        id: `collab:${link.id}`,
        source: link.ideaAId,
        target: link.ideaBId,
        type: "collab",
        className: `collab-overlay collab-${link.status}`,
        data: { path: arc.path, labelX: arc.labelX, labelY: arc.labelY, status: link.status, ...(held ? { held } : {}) },
        style: isProposed
          ? { stroke: "var(--blocked, #c47a1a)", strokeWidth: 1.6, strokeDasharray: "3 4" }
          : { stroke: "var(--accent, #2e7d6b)", strokeWidth: 1.75, strokeDasharray: "6 4" },
      }];
    });
  }, [nodes, wsLinks, ws.id, positions, boxes, heldByEdge, Boolean(overview)]);
  const connectionEdges: Edge[] = useMemo(() => {
    const drawn = draftNote?.from ? [...canvas.connections, { from: draftNote.from, to: DRAFT_ID }] : canvas.connections;
    return drawn.flatMap(({ from, to }) => {
      // A connection to a hidden idea waits until that idea is shown again.
      const [a, b] = [cardRect(from), cardRect(to)];
      if (!a || !b) return [];
      return [{ id: `connection:${from}:${to}`, source: from, target: to, type: "connection", className: "connection", data: { ...facingLine(a, b, 8), from, to } }];
    });
  }, [canvas.connections, draftNote, positions, shownNotes, measured]);
  const edges: Edge[] = useMemo(() => [...treeEdges, ...collabEdges, ...connectionEdges], [treeEdges, collabEdges, connectionEdges]);
  const canvasRef = useRef<HTMLDivElement | null>(null);
  const layoutRef = useRef<HTMLDivElement | null>(null);
  const [layoutWidth, setLayoutWidth] = useState<number | null>(null);
  const overviewWidth = layoutWidth ?? 776;
  const roomy = free || draftNote !== null;
  const height = useMemo(() => column ? 0 : overview
    ? Math.min(440, Math.max(roomy ? 320 : 150, bounds.height * Math.min(1, Math.max(0.7, (overviewWidth - 64) / Math.max(1, bounds.width))) + 40))
    : Math.min(760, Math.max(roomy ? FREE_MAP_MIN_HEIGHT : IDEA_MAP_MIN_HEIGHT, bounds.height * 0.8 + 48)),
    [bounds, roomy, Boolean(overview), Boolean(column), overviewWidth],
  );
  const panelRef = useRef<HTMLDivElement | null>(null);
  const [canvasSize, setCanvasSize] = useState<{ width: number; height: number }>({ width: 900, height });
  const [panelSize, setPanelSize] = useState<{ width: number; height: number }>({ width: 0, height: 0 });
  const [viewportWidth, setViewportWidth] = useState<number>(() => (typeof window !== "undefined" ? window.innerWidth : 1280));
  useIsomorphicLayoutEffect(() => {
    const layoutEl = layoutRef.current;
    const canvasEl = canvasRef.current;
    const measureLayout = () => {
      if (layoutEl) {
        const w = layoutEl.getBoundingClientRect().width;
        if (w > 0) setLayoutWidth((prev) => (prev !== null && Math.abs(prev - w) < 1 ? prev : w));
      }
      if (typeof window !== "undefined") setViewportWidth(window.innerWidth);
    };
    const measureCanvas = () => {
      if (!canvasEl) return;
      const rect = canvasEl.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setCanvasSize((prev) =>
          Math.abs(prev.width - rect.width) < 1 && Math.abs(prev.height - rect.height) < 1
            ? prev
            : { width: rect.width, height: rect.height },
        );
      }
    };
    measureLayout();
    measureCanvas();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", measureLayout);
      return () => window.removeEventListener("resize", measureLayout);
    }
    const layoutObs = layoutEl ? new ResizeObserver(measureLayout) : null;
    if (layoutEl) layoutObs!.observe(layoutEl);
    const canvasObs = canvasEl ? new ResizeObserver(measureCanvas) : null;
    if (canvasEl) canvasObs!.observe(canvasEl);
    window.addEventListener("resize", measureLayout);
    return () => {
      layoutObs?.disconnect();
      canvasObs?.disconnect();
      window.removeEventListener("resize", measureLayout);
    };
  }, []);
  const layoutMeasured = layoutWidth !== null;
  const [ownExpanded, setOwnExpanded] = useState(false);
  const expanded = overview ? overview.expanded : ownExpanded;
  const setExpanded = overview ? overview.onExpandedChange : setOwnExpanded;
  /** The page's right panel shows the inspector. */
  const outside = overview !== undefined;
  const inspectorMode: InspectorMode =
    outside ? "docked" : layoutWidth === null
      ? (viewportWidth <= 640 ? "sheet" : "overlay")
      : resolveInspectorMode(layoutWidth, viewportWidth);
  const minZoom = useMemo(
    () => fitMinZoom(bounds, { width: canvasSize.width, height: Math.max(height, canvasSize.height) }, 0.1),
    [bounds, canvasSize.width, canvasSize.height, height],
  );
  const fitOptions = useMemo(
    () => ({
      padding: { left: "56px" as const, right: "24px" as const, top: "20px" as const, bottom: "20px" as const },
      minZoom,
      maxZoom: 1,
    }),
    [minZoom],
  );
  const rootMeta = useMemo(() => {
    const rootNode = nodes.find((n) => n.parentId === null);
    const center = rootNode ? positions.get(rootNode.id) : undefined;
    const box = rootNode ? boxes.get(rootNode.id) : undefined;
    return center && box ? { center, box } : null;
  }, [nodes, positions, boxes]);
  const defaultViewport = useMemo(
    () => {
      const size = { width: canvasSize.width, height: Math.max(height, canvasSize.height) };
      return overview ? overviewViewport(bounds, size, rootMeta, margin, smallest) : computeReadableOpenViewport(bounds, size, rootMeta);
    },
    [bounds, canvasSize.width, canvasSize.height, height, rootMeta],
  );
  const pending = ideas.filter((i) => i.pending).length;
  const pendingLinks = wsLinks.filter((l) => l.status === "proposed").length;
  const [internalOpen, setInternalOpen] = useState<string | null>(null);
  const controlled = props.selectedNodeId !== undefined && props.onSelectNode !== undefined;
  const open = controlled ? (props.selectedNodeId ?? null) : internalOpen;
  const setOpen = (next: string | null | ((current: string | null) => string | null)) => {
    const resolved = typeof next === "function" ? next(open) : next;
    if (controlled) props.onSelectNode!(resolved);
    else setInternalOpen(resolved);
  };
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState("");
  const [edgeDrawer, setEdgeDrawer] = useState<{ open: boolean; edgeKey: string | null }>({ open: false, edgeKey: null });
  const [continuingHeldId, setContinuingHeldId] = useState<string | null>(null);
  const peerCount = props.peerEdgeCount ?? null;
  const heldSig = wsHeld.map((h) => `${h.id}:${h.pausedRevision}`).join(",");
  const peerRefreshKey = `${peerCount ? `${peerCount.total}:${peerCount.unread}:${peerCount.edges}:${peerCount.held ?? 0}` : "0:0:0:0"}|${heldSig}`;
  const openEdgeActivity = (edgeKey?: string | null) => {
    setEdgeDrawer({ open: true, edgeKey: edgeKey ?? null });
  };
  const continueHeld = (held: PeerHeldSummaryView) => {
    if (continuingHeldId) return;
    setContinuingHeldId(held.id);
    void continueHeldPeerRow(held)
      .then(() => flash(`Continued held exchange to "${held.toIdeaName}"`))
      .catch((err: unknown) => flash(err instanceof Error ? err.message : String(err), true))
      .finally(() => setContinuingHeldId(null));
  };
  const run = (p: Promise<unknown>, ok: string) =>
    p.then(() => flash(ok)).catch((err: unknown) => flash(err instanceof Error ? err.message : String(err), true));
  const openNode = nodes.find((n) => n.id === open) ?? null;
  const prevSelectionRef = useRef<string | null>(null);
  useEffect(() => {
    const previous = prevSelectionRef.current;
    prevSelectionRef.current = open;
    if (open === null || openNode) return;
    // A new selection of a done or dropped idea (from the rail or the activity feed) that "Show done/dropped"
    // hides: reveal done and dropped ideas. Any other way the open node disappears (the user clicks Hide done/dropped, or
    // the selected idea becomes done while done ideas are hidden) clears the selection instead, so
    // Hide done/dropped never turns itself back on.
    if (open !== previous && !showDone && ideas.some((idea) => idea.id === open)) {
      setShowDone(true);
      return;
    }
    setOpen(null);
  }, [open, openNode, showDone, ideas]);
  useIsomorphicLayoutEffect(() => {
    const panelEl = panelRef.current;
    if (!openNode || !panelEl) {
      setPanelSize((prev) => (prev.width === 0 && prev.height === 0 ? prev : { width: 0, height: 0 }));
      return;
    }
    const updatePanel = () => {
      const rect = panelEl.getBoundingClientRect();
      setPanelSize((prev) =>
        Math.abs(prev.width - rect.width) < 1 && Math.abs(prev.height - rect.height) < 1
          ? prev
          : { width: rect.width, height: rect.height },
      );
    };
    updatePanel();
    if (typeof ResizeObserver === "undefined") return;
    const obs = new ResizeObserver(updatePanel);
    obs.observe(panelEl);
    return () => obs.disconnect();
  }, [openNode?.id, inspectorMode]);
  useEffect(() => {
    if (!openNode) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.isComposing) setOpen(null);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [openNode]);
  const flow = useRef<ReactFlowInstance<MapFlowNode, Edge> | null>(null);
  const userMovedRef = useRef(false);
  const overviewFitRef = useRef(false);
  const moveStartViewportRef = useRef<Viewport | null>(null);
  const initialFitAppliedRef = useRef(false);
  const lastWsRef = useRef(ws.id);
  const prevOpenRef = useRef<string | null>(null);
  const prevModeRef = useRef<InspectorMode>(inspectorMode);
  const prevPositionsRef = useRef(positions);
  const prevExpandedRef = useRef(expanded);
  if (lastWsRef.current !== ws.id) {
    lastWsRef.current = ws.id;
    userMovedRef.current = false;
    overviewFitRef.current = false;
    initialFitAppliedRef.current = false;
  }

  const readCanvasGeometry = useCallback(() => {
    const canvasEl = canvasRef.current;
    if (!canvasEl) return null;
    const rect = canvasEl.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    let visibleWidth = rect.width;
    if (openNode && inspectorMode === "overlay" && panelRef.current) {
      const panelRect = panelRef.current.getBoundingClientRect();
      if (panelRect.width > 0) {
        const unoccluded = panelRect.left - rect.left;
        if (unoccluded > 0) visibleWidth = Math.max(120, Math.min(rect.width, unoccluded));
      }
    }
    const controlsEl = canvasEl.querySelector(".react-flow__controls");
    let controlsBox: ViewportRect | null = null;
    if (controlsEl) {
      const cRect = controlsEl.getBoundingClientRect();
      if (cRect.width > 0 && cRect.height > 0) {
        controlsBox = {
          x: cRect.left - rect.left,
          y: cRect.top - rect.top,
          width: cRect.width,
          height: cRect.height,
        };
      }
    }
    return { cw: rect.width, ch: rect.height, visibleWidth, controlsBox };
  }, [openNode, inspectorMode]);

  const applyViewport = useCallback(
    (duration: number) => {
      const rf = flow.current;
      if (!rf) return;
      if (overviewFitRef.current && !openNode && !overview) {
        void rf.fitView({ ...fitOptions, duration });
        return;
      }
      const geom = readCanvasGeometry();
      if (!geom) return;
      const canvas = { width: geom.visibleWidth, height: geom.ch };
      const current = rf.getViewport();
      const whole = overview !== undefined && overviewFit(bounds, canvas, margin, smallest) !== null;
      const target = overview && (whole || !openNode?.idea)
        ? overviewViewport(bounds, canvas, rootMeta, margin, smallest)
        : openNode
        ? computeSelectionViewport(openNode.id, nodes, positions, boxes, bounds, canvas, current,
            overview ? { x: 0, y: canvas.height, width: 0, height: 0 } : geom.controlsBox)
        : computeReadableOpenViewport(bounds, canvas, rootMeta, geom.controlsBox);

      if (
        Math.abs(target.x - current.x) > 0.5 ||
        Math.abs(target.y - current.y) > 0.5 ||
        Math.abs(target.zoom - current.zoom) > 0.002
      ) {
        void rf.setViewport(target, duration > 0 ? { duration } : undefined);
      }
    },
    [readCanvasGeometry, openNode, nodes, positions, boxes, bounds, rootMeta, fitOptions, Boolean(overview), margin],
  );

  // Re-fit or reveal only when selection, workstream, or unmoved layout changes; preserve manual user pan/zoom across resizes, font loads, and live refreshes.
  useEffect(() => {
    if (!layoutMeasured) return;
    const openChanged = prevOpenRef.current !== open;
    const modeChanged = prevModeRef.current !== inspectorMode;
    const positionsChanged = prevPositionsRef.current !== positions;
    const expandedChanged = prevExpandedRef.current !== expanded;
    prevOpenRef.current = open;
    prevModeRef.current = inspectorMode;
    prevPositionsRef.current = positions;
    prevExpandedRef.current = expanded;

    if (overview && userMovedRef.current) {
      // The user placed this map. Another view or Idea only brings the chosen card into sight.
      if (!expandedChanged && !openChanged) return;
      const moved = requestAnimationFrame(() => {
        const rf = flow.current;
        const geom = readCanvasGeometry();
        const card = open === null ? undefined : positions.get(open);
        if (!rf || !geom || !card) return;
        void rf.setViewport(
          revealNode(card, boxes.get(open!)!, { width: geom.visibleWidth, height: geom.ch }, rf.getViewport()),
          { duration: motionDuration() },
        );
      });
      return () => cancelAnimationFrame(moved);
    }
    if (expandedChanged) refit();
    // The overview opens no card while it shows Activity, and has no inspector to close.
    if (openChanged && open === null && !expandedChanged && !overview) {
      // Closing the inspector (Escape, Close, a pane click) keeps the camera where it is: treat the
      // current view as held, so a wide map does not snap back to the root.
      userMovedRef.current = true;
      overviewFitRef.current = false;
      return;
    }
    if (openChanged) {
      userMovedRef.current = false;
      overviewFitRef.current = false;
    }
    if (userMovedRef.current) return;

    const isInitial = !initialFitAppliedRef.current;
    const duration = isInitial || !openChanged ? 0 : motionDuration();

    let settleTimer: ReturnType<typeof setTimeout> | undefined;
    const frame = requestAnimationFrame(() => {
      if (!flow.current || userMovedRef.current) return;
      initialFitAppliedRef.current = true;
      applyViewport(duration);
      if (openChanged || modeChanged || positionsChanged) {
        settleTimer = setTimeout(() => {
          if (!userMovedRef.current) applyViewport(0);
        }, 320);
      }
    });
    return () => {
      cancelAnimationFrame(frame);
      if (settleTimer !== undefined) clearTimeout(settleTimer);
    };
  }, [
    layoutMeasured,
    open,
    openNode,
    inspectorMode,
    expanded,
    positions,
    boxes,
    bounds,
    canvasSize.width,
    canvasSize.height,
    panelSize.width,
    panelSize.height,
    height,
    fontsReady,
    applyViewport,
  ]);

  // A card that is being named has to be in sight, wherever the user left the map.
  const newCard = overview?.naming?.id;
  useEffect(() => {
    if (!newCard) return;
    const show = () => {
      const rf = flow.current;
      const geom = readCanvasGeometry();
      const card = positions.get(newCard);
      const box = boxes.get(newCard);
      if (rf && geom && card && box) void rf.setViewport(revealNode(card, box, { width: geom.visibleWidth, height: geom.ch }, rf.getViewport()));
    };
    const frame = requestAnimationFrame(show);
    const settled = setTimeout(show, 360); // after the map has fitted its new size
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(settled);
    };
  }, [newCard, positions]);

  // Free-form editing.

  /** Every edit fixes the places of all shown ideas, so what the user sees is what stays. */
  const namingId = overview?.naming?.id;
  const savedPlaces = () => new Map([...placed].filter(([id]) => id !== namingId));
  const pinned = (c: IdeaCanvas): IdeaCanvas => ({ ...c, positions: { ...roundAll(savedPlaces()), ...c.positions } });
  /** An existing connection returns the same canvas, so nothing is saved and no undo step is added. */
  const connected = (c: IdeaCanvas, from: string, to: string): IdeaCanvas =>
    c.connections.some((l) => (l.from === from && l.to === to) || (l.from === to && l.to === from))
      ? c
      : { ...pinned(c), connections: [...c.connections, { from, to }] };
  const moveCards = (targets: ReadonlyMap<string, CanvasPoint>) => {
    const to = roundAll(targets);
    edit((c) => {
      const base = pinned(c);
      const ideaMoves = Object.fromEntries(Object.entries(to).filter(([id]) => boxes.has(id) && id !== namingId));
      return { ...base, positions: { ...base.positions, ...ideaMoves }, notes: base.notes.map((n) => ({ ...n, ...to[n.id] })) };
    });
  };
  /** The cards that move together. An idea takes its sub-ideas along, except the root or with `alone`. */
  const movingWith = (ids: readonly string[], alone: boolean): Set<string> =>
    new Set([...ids, ...(alone ? [] : withDescendants(ids.filter((id) => id !== ws.id && boxes.has(id)), nodes))]);
  const dragStart = useRef<Map<string, CanvasPoint>>(new Map());
  /** Null while the pointer has barely moved, so an unsteady click still opens the card. */
  const dragTargets = (grabbed: MapFlowNode): Map<string, CanvasPoint> | null => {
    const origin = dragStart.current.get(grabbed.id);
    if (!origin) return null;
    const dx = grabbed.position.x - origin.x;
    const dy = grabbed.position.y - origin.y;
    if (!drag && Math.hypot(dx, dy) * (flow.current?.getZoom() ?? 1) <= CLICK_SLACK) return null;
    const moved = new Map([...dragStart.current].map(([id, at]) => [id, { x: at.x + dx, y: at.y + dy }]));
    const parentId = nodes.find((n) => n.id === grabbed.id)?.parentId;
    const branch = withDescendants([grabbed.id], nodes);
    // Only a branch dragged as a whole turns around. A hand-picked group keeps its shape.
    if (!parentId || moved.size !== branch.size || [...moved.keys()].some((id) => !branch.has(id))) return moved;
    return turnBranch(new Map([...moved].map(([id, at]) => [id, rectOf(at, boxes.get(id)!)])), grabbed.id, origin.x, cardRect(parentId)!);
  };
  /** Keeps the camera still while the user arranges cards. */
  const holdCamera = () => {
    userMovedRef.current = true;
    overviewFitRef.current = false;
  };
  const writeNoteAt = (at: CanvasPoint, from: string | null = null) => {
    holdCamera();
    setPicked(new Set());
    setDraftNote({ at, from });
    setEditingId(DRAFT_ID);
  };
  const addNote = () => {
    const rect = canvasRef.current?.getBoundingClientRect();
    if (!flow.current || !rect) return;
    const middle = flow.current.screenToFlowPosition({ x: rect.left + rect.width / 2, y: rect.top + rect.height / 3 });
    const cards = [...placed.keys(), ...canvas.notes.map((n) => n.id)].map((id) => cardRect(id)!);
    writeNoteAt(freeSpot({ x: middle.x - NOTE_WIDTH / 2, y: middle.y, width: NOTE_WIDTH, height: NOTE_MIN_HEIGHT }, cards));
  };
  const tidyUp = () => {
    const tidy = tidyPositions(treeNodes, treeShape);
    const [from, to] = [tidy.get(ws.id)!, placed.get(ws.id)!];
    refit();
    edit((c) => {
      if (c.notes.length + c.connections.length === 0) return { ...c, positions: {} };
      // The root stays put, so notes keep their place beside the tree. A note the tree now covers moves below it.
      const next = new Map([...tidy].map(([id, at]) => [id, { x: at.x - from.x + to.x, y: at.y - from.y + to.y }]));
      const taken = [...next].map(([id, at]) => rectOf(at, boxes.get(id)!));
      const notes = c.notes.map((n) => {
        const at = freeSpot(rectOf(n, noteBox(n.id)), taken);
        taken.push(rectOf(at, noteBox(n.id)));
        return { ...n, x: Math.round(at.x), y: Math.round(at.y) };
      });
      return { ...c, positions: roundAll(next), notes };
    });
  };
  const removeNotes = (ids: ReadonlySet<string>) => {
    edit((c) => ({
      ...c,
      notes: c.notes.filter((n) => !ids.has(n.id)),
      connections: c.connections.filter((l) => !ids.has(l.from) && !ids.has(l.to)),
    }));
    canvasRef.current?.focus({ preventScroll: true });
  };
  /** A note joined to exactly one idea becomes its sub-idea. Any other note goes under the workstream. */
  const ideaParent = (noteId: string): MapNode => {
    const neighbors = canvas.connections.flatMap((l) => (l.from === noteId ? [l.to] : l.to === noteId ? [l.from] : []));
    const joined = nodes.filter((n) => n.idea && n.idea.pending !== "new" && neighbors.includes(n.id));
    return joined.length === 1 ? joined[0]! : nodes[0]!;
  };
  const promoting = useRef(new Set<string>());
  const makeIdea = (noteId: string) => {
    const note = canvas.notes.find((n) => n.id === noteId);
    // A second click before the server answers must not make a second idea.
    if (!note || promoting.current.has(noteId)) return;
    promoting.current.add(noteId);
    const parent = ideaParent(noteId);
    const text = note.text.trim();
    const [firstLine = "", ...rest] = text.split("\n");
    const fits = firstLine.length <= 120;
    const name = fits ? firstLine : `${firstLine.slice(0, 119)}…`;
    void createIdea(parent.id, name, fits ? rest.join("\n").trim() : text).then(
      ({ id }) => {
        const swap = (cardId: string) => (cardId === noteId ? id : cardId);
        edit((c) => ({
          positions: { ...pinned(c).positions, [id]: { x: note.x, y: note.y } },
          notes: c.notes.filter((n) => n.id !== noteId),
          // The parent line replaces the arrow between the two.
          connections: c.connections
            .map((l) => ({ from: swap(l.from), to: swap(l.to) }))
            .filter((l) => !(l.from === id && l.to === parent.id) && !(l.to === id && l.from === parent.id)),
        }));
        // Undo would bring the note back beside its idea.
        sync.forgetHistory();
        flash(`Added: ${name}`);
      },
      (err: unknown) => {
        promoting.current.delete(noteId);
        flash(err instanceof Error ? err.message : String(err), true);
      },
    );
  };
  const [hoveredConnection, setHoveredConnection] = useState<string | null>(null);
  const canvasActions: CanvasActions = {
    editable,
    editingId,
    activeNoteId: picked.size === 1 && !drag ? [...picked][0]! : null,
    hoveredConnection,
    startEdit: (id) => {
      holdCamera();
      setEditingId(id);
    },
    finishEdit: (id, raw) => {
      const text = raw.trimEnd();
      setEditingId((current) => (current === id ? null : current));
      if (id === DRAFT_ID) {
        setDraftNote(null);
        if (!text.trim() || !draftNote) return;
        const note: CanvasNote = { id: crypto.randomUUID(), text, color: "", x: Math.round(draftNote.at.x), y: Math.round(draftNote.at.y) };
        edit((c) => {
          const next = { ...pinned(c), notes: [...c.notes, note] };
          return draftNote.from ? connected(next, draftNote.from, note.id) : next;
        });
      } else if (!text.trim()) {
        removeNotes(new Set([id]));
      } else if (canvas.notes.find((n) => n.id === id)?.text !== text) {
        edit((c) => ({ ...c, notes: c.notes.map((n) => (n.id === id ? { ...n, text } : n)) }));
      }
    },
    setColor: (id, color) => edit((c) => ({ ...c, notes: c.notes.map((n) => (n.id === id ? { ...n, color } : n)) })),
    removeNote: (id) => removeNotes(new Set([id])),
    ideaParentName: (id) => ideaParent(id).name,
    makeIdea,
    removeConnection: (from, to) =>
      edit((c) => ({ ...c, connections: c.connections.filter((l) => l.from !== from || l.to !== to) })),
  };
  const onNodesChange = (changes: NodeChange<MapFlowNode>[]) => {
    const sizes = changes.flatMap((c) => (c.type === "dimensions" && c.dimensions ? [[c.id, c.dimensions] as const] : []));
    if (sizes.length > 0) setMeasured((prev) => new Map([...prev, ...sizes]));
    const picks = changes.flatMap((c) => (c.type === "select" ? [c] : []));
    if (picks.length > 0) {
      setPicked((prev) => {
        // Drops removed cards, so a card that undo brings back does not join a newer selection.
        const next = new Set([...prev].filter((id) => picked.has(id)));
        for (const { id, selected } of picks) selected ? next.add(id) : next.delete(id);
        return next;
      });
    }
  };
  const onCanvasKeyDown = (e: ReactKeyboardEvent) => {
    if (!editable || isTyping(e.target)) return;
    if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === "z") {
      e.preventDefault();
      sync.undo();
    } else if (e.key === "Delete" || e.key === "Backspace") {
      // Ideas are records with findings and chats, so a key press never deletes one.
      // A focused card outside the selection stands for itself.
      const id = (e.target as Element).closest<HTMLElement>(".react-flow__node")?.dataset.id;
      const targets = !id || picked.has(id) ? picked : new Set([id]);
      const notes = new Set(canvas.notes.filter((n) => targets.has(n.id)).map((n) => n.id));
      if (notes.size === 0) return;
      e.preventDefault();
      removeNotes(notes);
    } else if (e.shiftKey && NUDGE[e.key]) {
      const id = (e.target as Element).closest<HTMLElement>(".react-flow__node")?.dataset.id;
      if (!id && picked.size === 0) return;
      e.preventDefault();
      holdCamera();
      const by = NUDGE[e.key]!;
      const cards = [...movingWith(!id || picked.has(id) ? [...picked] : [id], e.altKey)];
      moveCards(new Map(cards.flatMap((card) => {
        const at = cardRect(card);
        return at ? [[card, { x: at.x + by.x, y: at.y + by.y }] as const] : [];
      })));
    }
  };
  const refit = () => {
    userMovedRef.current = false;
    overviewFitRef.current = true;
  };
  const showExpanded = (next: boolean) => {
    if (!overview) refit();
    setExpanded(next);
  };
  useEffect(() => {
    // Beside a conversation a card is always selected, so there Escape only leaves the full view.
    if (!expanded || (openNode && !column)) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.isComposing && !(column && isTyping(e.target!))) showExpanded(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [expanded, openNode, Boolean(column)]);
  // Show the map only at its saved places, never the automatic tree sliding into them.
  const [settledFor, setSettledFor] = useState<string | null>(null);
  useEffect(() => {
    if (canvasStatus === "loading") return;
    const frame = requestAnimationFrame(() => setSettledFor(ws.id));
    return () => cancelAnimationFrame(frame);
  }, [canvasStatus, ws.id]);

  const addForm = adding && !props.hubInspector && (
    <form
      className="ws-new"
      onSubmit={(e) => {
        e.preventDefault();
        const name = draft.trim();
        if (!name) return setAdding(false);
        // Under the root; a sub-idea is added from its parent's panel. The draft stays if the add fails.
        void createIdea(ws.id, name).then(
          () => {
            flash(`Added: ${name}`);
            setDraft("");
            setAdding(false);
          },
          (err: unknown) => flash(err instanceof Error ? err.message : String(err), true),
        );
      }}
    >
      <input autoFocus value={draft} maxLength={120} placeholder="New agent" aria-label="New agent" onChange={(e) => setDraft(e.target.value)} />
      <button type="submit" className="link">Add</button>
      <button type="button" className="link" onClick={() => setAdding(false)}>Cancel</button>
    </form>
  );
  const fits = overviewFit(bounds, { width: canvasSize.width, height: Math.max(height, canvasSize.height) }, margin, smallest) !== null;
  const inspector = openNode && (props.hubInspector ? (
    <div ref={panelRef} className={`panel idea-panel mode-${inspectorMode}`} role="region"
         aria-label={`Hub inspector for ${openNode.name}`}>
      <div className="idea-section idea-panel-head">
        <strong className="idea-panel-title">{openNode.name}</strong>
        <button type="button" className="idea-close" onClick={() => setOpen(null)}>Close</button>
      </div>
      {props.hubInspector(openNode.id)}
    </div>
  ) : (
    <IdeaPanel
      key={openNode.id}
      panelRef={panelRef}
      node={openNode}
      inspectorMode={inspectorMode}
      onClose={() => setOpen(null)}
    />
  ));

  const doneToggle = (hiddenDone > 0 || (showDone && ideas.some((i) => i.status === "done" || i.status === "dropped"))) && (
    <ToolButton pressed={showDone} onClick={() => setShowDone(!showDone)}>{showDone ? "Show done" : `Show ${hiddenDone} done`}</ToolButton>
  );

  return (
    <div className={`ideas ${expanded ? "is-expanded" : ""} ${overview ? "is-overview" : ""} ${column ? "is-column" : ""}`}>
      {overview ? (
        <div className="ov-map-head">
          {expanded && overview.lead}
          {column ? !(compact && adding) && column.title : <h2>Agents map</h2>}
          {addForm}
          {!compact && !fixed && doneToggle && <ToolGroup>{doneToggle}</ToolGroup>}
          {editable && (expanded || fixed || free || canUndo) && (
            <ToolGroup>
              {(expanded || fixed) && <ToolButton icon="note" onClick={addNote} title="Or double-click empty space">Note</ToolButton>}
              {free && <ToolButton icon="tidy" onClick={tidyUp} title="Put the agents back in a tree. Notes and connections stay.">Tidy up</ToolButton>}
              {canUndo && <IconButton icon="undo" label="Undo the last map change (⌘Z)" onClick={() => sync.undo()} />}
            </ToolGroup>
          )}
          <ToolGroup>
            <IconButton icon="plus" label={props.hubInspector ? "Edit Main or add an agent" : "New agent"} onClick={() => (overview.onAdd ? overview.onAdd() : props.hubInspector ? setOpen(ws.id) : setAdding(true))} />
            {column?.tools}
            {!fixed && <IconButton icon={expanded ? "shrink" : "expand"} label={expanded ? "Close full view" : "Full view"} onClick={() => showExpanded(!expanded)} />}
          </ToolGroup>
        </div>
      ) : (
      <div className="workers-head">
        <span className="ideas-title" onClick={(e) => e.stopPropagation()}>
          Agents ({ideas.length}){pending > 0 && <span className="pill p-blocked"> {pending} to approve</span>}
          {pendingLinks > 0 && (
            <span className="pill p-blocked" title="Collab link proposals waiting for your approval">
              {" "}{pendingLinks} link{pendingLinks === 1 ? "" : "s"} to approve
            </span>
          )}
          {(hiddenDone > 0 || showDone) && (
            <button type="button" className="link" aria-pressed={showDone} onClick={() => setShowDone(!showDone)}>
              {showDone ? "Hide done/dropped" : `Show done/dropped (${hiddenDone})`}
            </button>
          )}
          {props.hubInspector ? (
            <button type="button" className="link" onClick={() => setOpen(ws.id)}>Edit root or add agent</button>
          ) : adding ? addForm : (
            <button type="button" className="link add-idea" onClick={() => setAdding(true)} title="Add a persistent agent under the project. To add one under another agent, click that agent on the map.">
              + Add agent
            </button>
          )}
          {!props.hubInspector && <button
            type="button"
            className={`link edge-activity-trigger ${edgeDrawer.open ? "open" : ""}`}
            aria-expanded={edgeDrawer.open}
            title="Inspect passive peer mailbox exchanges across linked agents (dedicated human read cursor)"
            onClick={() => setEdgeDrawer((prev) => ({ open: !prev.open, edgeKey: prev.open ? null : prev.edgeKey }))}
          >
            Edge activity
            {wsHeld.length > 0 && (
              <span className="pill p-blocked edge-trigger-badge"> Paused ({wsHeld.length})</span>
            )}
            {peerCount && peerCount.unread > 0 ? (
              <span className="pill p-queued edge-trigger-badge"> {peerCount.unread} unread</span>
            ) : peerCount && peerCount.total > 0 ? (
              <span className="edge-trigger-count"> ({peerCount.total})</span>
            ) : null}
          </button>}
        </span>
        {!props.hubInspector && <span className="links">
          {ws.workerRouting?.mode==="server" ? (
            <span className="no-coord">Server dispatch · {ws.workerRouting.state==="active"
              ? ws.workerRouting.eligibleIdeas.length===1 ? "1 eligible agent" : ws.workerRouting.eligibleIdeas.length+" eligible agents"
              : ws.workerRouting.state==="no-eligible-idea" ? "No eligible agents" : ws.workerRouting.state}</span>
          ) : <span className="no-coord">Worker dispatch unavailable</span>}
        </span>}
      </div>
      )}
      <Ctx.Provider
        value={{
          props,
          nodes,
          names,
          open,
          toggleNode: (id) => setOpen((current) => current === id ? null : id),
          selectNode: (id) => setOpen(id),
          openEdgeActivity,
          continuingHeldId,
          continueHeld,
          run,
        }}
      >
        {edgeDrawer.open && (
          <EdgeActivity
            ws={ws}
            initialEdgeKey={edgeDrawer.edgeKey}
            allAgents={props.allAgents}
            now={props.now}
            refreshKey={peerRefreshKey}
            flash={flash}
            onClose={() => setEdgeDrawer({ open: false, edgeKey: null })}
          />
        )}
        <div
          ref={layoutRef}
          className={`idea-layout ${openNode && !outside ? "with-panel" : ""} inspector-${inspectorMode}`}
          data-inspector-mode={inspectorMode}
        >
          <CanvasCtx.Provider value={canvasActions}>
          <div
            ref={canvasRef}
            className={["idea-canvas", editable && "is-free", settledFor !== ws.id && "is-loading", drag && "is-moving"].filter(Boolean).join(" ")}
            style={{ minHeight: expanded || column ? 0 : height }}
            tabIndex={-1}
            onKeyDown={onCanvasKeyDown}
            onDoubleClick={(e) => {
              if (!editable || !flow.current || !(e.target as Element).classList.contains("react-flow__pane")) return;
              const at = flow.current.screenToFlowPosition({ x: e.clientX, y: e.clientY });
              writeNoteAt({ x: at.x - 12, y: at.y - 18 });
            }}
          >
            <ReactFlow
              nodes={flowNodes}
              onNodesChange={onNodesChange}
              onNodeDragStart={(e, node, grabbed) => {
                const cards = movingWith(grabbed.map((n) => n.id), e.altKey);
                dragStart.current = new Map([...cards].flatMap((id) => {
                  const at = cardRect(id);
                  return at ? [[id, { x: at.x, y: at.y }] as const] : [];
                }));
              }}
              onNodeDrag={(_, node) => {
                const targets = dragTargets(node);
                if (!targets) return;
                holdCamera();
                setDrag(targets);
              }}
              onNodeDragStop={(_, node) => {
                const targets = dragTargets(node);
                if (targets) moveCards(targets);
                setDrag(null);
              }}
              onConnectEnd={(e, connection) => {
                const from = connection.fromNode?.id;
                if (!from || !flow.current) return;
                const { clientX: x, clientY: y } = "changedTouches" in e ? e.changedTouches[0]! : e;
                // Any part of a card is a target, not only its dots.
                const under = document.elementsFromPoint(x, y).filter((el) => canvasRef.current?.contains(el));
                const to = under.map((el) => el.closest<HTMLElement>(".react-flow__node")?.dataset.id).find(Boolean);
                if (to && to !== from) edit((c) => connected(c, from, to));
                else if (!to && under.some((el) => el.classList.contains("react-flow__pane"))) {
                  const at = flow.current.screenToFlowPosition({ x, y });
                  writeNoteAt({ x: at.x - 12, y: at.y - 18 }, from);
                }
              }}
              onEdgeMouseEnter={(_, edge) => setHoveredConnection(edge.id)}
              onEdgeMouseLeave={() => setHoveredConnection(null)}
              edges={edges}
              nodeTypes={NODE_TYPES}
              edgeTypes={EDGE_TYPES}
              onPaneClick={() => setOpen(null)}
              defaultViewport={defaultViewport}
              onInit={(rf) => {
                flow.current = rf;
                if (layoutMeasured) {
                  initialFitAppliedRef.current = true;
                  applyViewport(0);
                }
              }}
              onMoveStart={(event, viewport) => {
                if (event) moveStartViewportRef.current = viewport;
                // One step of a scroll reports a start and no move.
                if (overview && event?.type === "wheel") holdCamera();
              }}
              onMove={(event, viewport) => {
                if (!event || !moveStartViewportRef.current) return;
                if (viewportMoved(moveStartViewportRef.current, viewport)) {
                  userMovedRef.current = true;
                  overviewFitRef.current = false;
                }
              }}
              onMoveEnd={(event, viewport) => {
                const start = moveStartViewportRef.current;
                moveStartViewportRef.current = null;
                if (!event) return;
                if (viewportMoved(start, viewport)) {
                  userMovedRef.current = true;
                  overviewFitRef.current = false;
                }
              }}
              nodesFocusable={false}
              edgesFocusable={false}
              elementsSelectable={editable}
              nodesDraggable={editable}
              nodesConnectable={editable}
              connectionMode={ConnectionMode.Loose}
              connectOnClick={false}
              deleteKeyCode={null}
              multiSelectionKeyCode={["Shift", "Meta", "Control"]}
              // React Flow's own threshold drops the distance covered before it, so a fast drag would land short.
              nodeDragThreshold={0}
              nodeClickDistance={CLICK_SLACK}
              zoomOnDoubleClick={!editable}
              zoomOnScroll={false}
              panOnScroll={expanded || Boolean(column)}
              preventScrolling={expanded || Boolean(column)}
              minZoom={minZoom}
            >
              {editable && !overview && <Background gap={24} size={1.5} color="var(--map-border)" />}
              {editable && !overview && (
                <Panel position="top-left" className="canvas-tools">
                  <button type="button" onClick={addNote} title="Or double-click empty space">+ Note</button>
                  <button type="button" aria-pressed={expanded} onClick={() => showExpanded(!expanded)}>{expanded ? "Close full view" : "Full view"}</button>
                  {/* These two come and go, so they sit last and never shift another button under the pointer. */}
                  {free && <button type="button" onClick={tidyUp} title="Put the agents back in a tree. Notes and connections stay.">Tidy up</button>}
                  {canUndo && <button type="button" onClick={() => sync.undo()} title="Undo the last map change (⌘Z)">Undo</button>}
                </Panel>
              )}
              {(!overview || expanded || fixed || !fits) && <Controls
                showInteractive={false}
                fitViewOptions={fitOptions}
                onZoomIn={() => {
                  userMovedRef.current = true;
                  overviewFitRef.current = false;
                }}
                onZoomOut={() => {
                  userMovedRef.current = true;
                  overviewFitRef.current = false;
                }}
                onFitView={() => {
                  userMovedRef.current = false;
                  overviewFitRef.current = true;
                }}
              />}
            </ReactFlow>
            {(compact || fixed) && doneToggle && <div className="ov-map-done">{doneToggle}</div>}
          </div>
          </CanvasCtx.Provider>
          {openNode && inspectorMode === "overlay" && (
            <div className="idea-overlay-scrim" aria-hidden="true" onClick={() => setOpen(null)} />
          )}
          {!outside ? inspector : overview.inspectorHost && createPortal(inspector, overview.inspectorHost)}
        </div>
      </Ctx.Provider>
    </div>
  );
}

/** The chat you talk to about an Idea, or about the workstream when `ideaId` is null. */
export function chatOf(ideaId: string | null, ws: WorkstreamView, agents: AgentView[]): AgentView | null {
  return ideaId === null
    ? agents.find((a) => a.id === ws.mainId) ?? null
    : ideaAgent({ id: ideaId, name: "", idea: { id: ideaId } as IdeaView, parentId: ws.id }, ws, agents);
}

/** The inspector on its own, for a page that does not show it beside the map. */
export function IdeaInspector({ nodeId, links, ...props }: Omit<IdeaMapProps, "overview" | "hubInspector" | "selectedNodeId" | "onSelectNode"> & {
  nodeId: string;
  /** Shows the links with other agents: where a linked agent opens, and the messages along a link. */
  links?: { onNode: (id: string) => void; onEdge: (edgeKey: string | null) => void };
}) {
  const nodes = mapNodes(props.ws, props.ideas);
  const node = nodes.find((n) => n.id === nodeId);
  if (!node) return null;
  const run = (work: Promise<unknown>, ok: string) =>
    work.then(() => props.flash(ok), (err: unknown) => props.flash(err instanceof Error ? err.message : String(err), true));
  const ignore = () => {};
  return (
    <Ctx.Provider value={{
      props: { ...props, overview: { cards: new Map(), inspectorHost: null, expanded: false, onExpandedChange: ignore, links: links !== undefined } },
      nodes, names: false, open: nodeId, toggleNode: ignore,
      selectNode: (id) => id !== null && links?.onNode(id), openEdgeActivity: (key) => links?.onEdge(key ?? null), continuingHeldId: null, continueHeld: ignore, run,
    }}>
      <IdeaPanel key={nodeId} node={node} inspectorMode="docked" panelRef={{ current: null }} onClose={ignore} />
    </Ctx.Provider>
  );
}

function IdeaPanel({
  node,
  inspectorMode,
  panelRef,
  onClose,
}: {
  node: MapNode;
  inspectorMode: InspectorMode;
  panelRef: RefObject<HTMLDivElement | null>;
  onClose: () => void;
}) {
  const { props, run } = useContext(Ctx)!;
  const { allAgents, now, renderOpen, workstreams, ws } = props;
  const idea = node.idea;
  const agent = ideaAgent(node, ws, allAgents);
  const threads = idea ? eligibleThreadCandidates(idea.id, agent?.id ?? null, ws, allAgents, workstreams) : [];
  const [findings, setFindings] = useState<FindingView[] | null>(null);
  const [detail, setDetail] = useState<IdeaDetail | null>(null);
  useEffect(() => {
    if (!idea) return;
    getIdea(idea.id)
      .then(setDetail)
      .catch(() => setDetail(null));
  }, [idea?.id, idea?.pending, idea?.hasPlan, idea?.rationale]);
  const [name, setName] = useState(node.name);
  const [desc, setDesc] = useState(idea?.description ?? "");
  const [sub, setSub] = useState("");
  useEffect(() => {
    ideaFindings(node.id)
      .then(setFindings)
      .catch(() => setFindings([]));
  }, [node.id, idea?.latestFinding?.at, props.rootFinding?.at]);
  const [waiting, setWaiting] = useState<MessageView[]>([]);
  useEffect(() => {
    if (!agent?.id || (agent.queued ?? 0) <= 0) {
      setWaiting([]);
      return;
    }
    let cancelled = false;
    listMessages(agent.id)
      .then((msgs) => {
        if (cancelled) return;
        setWaiting(
          msgs
            .filter((m) => m.outcome === "queued" && m.readAt === null)
            .sort((a, b) => a.sentAt - b.sentAt),
        );
      })
      .catch(() => {
        if (!cancelled) setWaiting([]);
      });
    return () => {
      cancelled = true;
    };
  }, [agent?.id, agent?.queued]);
  const statusChip = idea ? (idea.pending ? "Pending" : idea.status) : "Project";
  const statusChipClass = idea ? (idea.pending ? "s-pending" : `s-${idea.status}`) : "s-root";

  return (
    <div
      ref={panelRef}
      className={`panel idea-panel mode-${inspectorMode}`}
      role="region"
      aria-label={`Inspector for ${node.name}`}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="idea-section idea-panel-head">
        <div className="idea-panel-title-wrap">
          <span className={`idea-status-chip ${statusChipClass}`}>{statusChip}</span>
          <strong className="idea-panel-title">{node.name}</strong>
        </div>
        <button type="button" className="idea-close" onClick={onClose}>
          {inspectorMode === "sheet" ? "← Back to map" : "Close"}
        </button>
      </div>
      {idea && (idea.proposedBy || idea.pending) && (
        <WhySection idea={idea} detail={detail} allAgents={allAgents} now={now} />
      )}
      {waiting.length > 0 && (
        <div className="idea-section">
          <span className="idea-section-label">Waiting for this thread ({waiting.length})</span>
          <span className="sub">The thread gets these with the next prompt you send there.</span>
          <div className="findings-scroll" tabIndex={0} aria-label="Queued messages list">
            <ul className="findings">
              {waiting.map((m) => {
                const sender = m.fromAgentId
                  ? (allAgents.find((a) => a.id === m.fromAgentId)?.title ?? "unknown agent")
                  : "you";
                return (
                  <li key={m.id}>
                    {m.text}
                    <div className="finding-meta">
                      <span>{sender} · {ago(m.sentAt, now)}</span>
                    </div>
                  </li>
                );
              })}
            </ul>
          </div>
        </div>
      )}
      {idea && (
        <div className="editor">
          <label>
            Name
            <input value={name} maxLength={120} onChange={(e) => setName(e.target.value)} />
          </label>
          <label>
            Status
            <select value={idea.status} onChange={(e) => run(patchIdea(idea.id, { status: e.target.value }), `Status: ${e.target.value}`)}>
              {IDEA_STATUSES.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
          </label>
          <label className="wide">
            Description
            <input value={desc} maxLength={4000} placeholder="what this agent is for" onChange={(e) => setDesc(e.target.value)} />
          </label>
          <div className="actions">
            <button
              type="button"
              onClick={() => {
                // Deleting cannot be undone: ask first, naming what goes with the idea.
                const ok = window.confirm(
                  `Delete the persistent agent "${node.name}"?\n\nIts findings, its reason and plan, and its link to a connected chat are deleted too. This cannot be undone.`,
                );
                if (ok) run(deleteIdea(idea.id), `Deleted: ${node.name}`);
              }}
              title="Only an agent with no agents under it can be deleted"
            >
              Delete
            </button>
            <button type="button" className="primary" onClick={() => run(patchIdea(idea.id, { name: name.trim(), description: desc }), "Saved")}>
              Save
            </button>
          </div>
        </div>
      )}
      <div className="idea-section">
        <form
          className="ws-new"
          onSubmit={(e) => {
            e.preventDefault();
            const name = sub.trim();
            // Keep the draft when the add fails (for example under a pending idea).
            if (name) void createIdea(node.id, name).then(() => { setSub(""); props.flash(`Added: ${name}`); }, (err: unknown) => props.flash(err instanceof Error ? err.message : String(err), true));
          }}
        >
          <input value={sub} maxLength={120} placeholder={idea ? "Add an agent under this one" : "Add an agent"} onChange={(e) => setSub(e.target.value)} />
          <button type="submit" className="idea-btn">
            Add
          </button>
        </form>
        {ws.workerRouting?.mode==="server" ? (
          <p className="empty small">{
            ws.workerRouting.state === "draining" ? "Worker dispatch is draining. New requests are paused."
            : ws.workerRouting.state === "unavailable" || ws.workerRouting.state === "stopped" ? "Worker dispatch is unavailable for this project."
            : !idea ? "Connect a Desktop chat to a persistent agent to request workers automatically."
            : idea.pending || idea.status === "done" || idea.status === "dropped" ? "Worker requests require an open or active agent with no pending decision."
            : !agent || !ws.threadIds.includes(agent.id) ? "Connect a Desktop chat to this agent to enable worker requests."
            : ws.workerRouting.eligibleIdeas.some(o => o.idea === idea.id && o.agent === agent.id)
              ? "Request workers from the connected chat."
              : "Direct worker requests are unavailable for this agent. The server checks the connected Desktop chat automatically."
          }</p>
        ) : null}
      </div>
      <div className="idea-section agent-section">
        <span className="idea-section-label">{idea ? "Connected chat" : "Main (the root's agent)"}</span>
        {agent ? (() => {
          const agentDot = resolveAgentDot(agent, props.triage, props.workstreams ?? [ws], now);
          const sessionInfo = resolveExplicitTranscriptSession(agent);
          const att = props.triage?.byAgentKey[agent.key];
          const markSid = att?.sessionId ?? sessionInfo.sessionId;
          return (
            <div className="idea-agent">
              <div className="idea-agent-main">
                <StatusDot dot={agentDot} />
                <div className="idea-agent-text">
                  <span className="idea-agent-title">{agent.title}</span>
                  <span className="idea-agent-meta">{agent.kind} · {agentDot.status}</span>
                </div>
              </div>
              <div className="idea-agent-actions">
                {agentDot.status === "done" && markSid && (
                  <button
                    type="button"
                    className="link"
                    onClick={() =>
                      run(
                        markTriageRead({
                          items: [
                            {
                              sessionId: markSid,
                              displayedHighWaterSeq: att?.latestAssistantSeq ?? 0,
                              ...(att?.latestAssistantUid ? { displayedHighWaterUid: att.latestAssistantUid } : {}),
                              markSeenNew: true,
                              ...(!att?.latestAssistantUid && !att?.latestAssistantSeq ? { seenAt: now } : {}),
                            },
                          ],
                        }),
                        `Marked read: ${agent.title}`,
                      )
                    }
                  >
                    Mark read
                  </button>
                )}
                {renderOpen(agent)}
                {idea && (
                  <button type="button" className="link" onClick={() => run(patchAgent(agent.id, { ideaId: null }), `Unlinked: ${agent.title}`)}>
                    Unlink
                  </button>
                )}
              </div>
            </div>
          );
        })() : (
          <span className="sub">{idea?.hubChat
            ? `“${idea.hubChat.title}” on another machine of the hub. A thread that you link here takes its place.`
            : "No thread yet. Start one in Claude, Codex or Antigravity, then link it here."}</span>
        )}
        {idea ? (
          <select
            className="idea-select"
            aria-label="Set connected chat"
            value=""
            onChange={(e) => {
              const t = threads.find((x) => x.id === e.target.value);
              if (t) run(patchAgent(t.id, { ideaId: idea.id }), `“${t.title}” is now the connected chat of “${node.name}”`);
            }}
          >
            <option value="">{agent ? "Replace with another chat…" : "Set connected chat…"}</option>
            {threads.map((t) => (
              <option key={t.id} value={t.id}>
                {formatThreadOption(t)}
              </option>
            ))}
          </select>
        ) : (
          <MainPicker ws={ws} agents={allAgents} workstreams={workstreams} run={run} />
        )}
      </div>
      {idea && (!props.overview || props.overview.links) && <CollabLinksSection idea={idea} />}
      {!props.overview && <div className="idea-section">
        <TodoMemo
          ws={ws}
          ideas={props.ideas}
          focusOwnerId={idea ? idea.id : null}
          externalRevision={props.todoRevision ?? null}
          compact
          flash={props.flash}
        />
      </div>}
      <div className="idea-section findings-section">
        <span className="idea-section-label">Findings</span>
        {findings === null ? (
          <p className="empty small">Loading.</p>
        ) : findings.length === 0 ? (
          <p className="empty small">No findings yet.</p>
        ) : (
          <div className="findings-scroll" tabIndex={0} aria-label="Findings list">
            <ul className="findings">
              {findings.map((f) => {
                const author = f.by !== "user" ? allAgents.find((a) => a.id === f.by) : undefined;
                return (
                  <li key={`${f.at}-${f.text.slice(0, 20)}`}>
                    {f.text}
                    <div className="finding-meta">
                      <span>{byName(f.by, allAgents)} · {ago(f.at, now)}</span>
                      {author && <span className="finding-open">{renderOpen(author)}</span>}
                    </div>
                  </li>
                );
              })}
            </ul>
          </div>
        )}
      </div>
    </div>
  );
}

const PENDING_TITLE: Record<string, string> = {
  new: "Why it was suggested",
  done: "Why mark it done",
  dropped: "Why drop it",
};

/** The submitted reason and plan for a proposal, with Accept / Reject while it waits. */
function WhySection({ idea, detail, allAgents, now }: { idea: IdeaView; detail: IdeaDetail | null; allAgents: AgentView[]; now: number }) {
  const { run } = useContext(Ctx)!;
  const reason = idea.pending && idea.pending !== "new" ? idea.pendingReason : idea.rationale;
  const who = idea.proposedBy ? byName(idea.proposedBy, allAgents) : null;
  return (
    <div className={`idea-section why-section ${idea.pending ? "is-pending" : ""}`}>
      <div className="why-head">
        <strong>{PENDING_TITLE[idea.pending ?? "new"]}</strong>
        {who && (
          <span className="sub">
            by {who}
            {idea.proposedAt ? ` · ${ago(idea.proposedAt, now)}` : ""}
          </span>
        )}
      </div>
      <p className={reason ? "why-text" : "why-text missing"}>
        {reason ?? "No reason given. Ask in the Main chat before you accept."}
      </p>
      {(idea.pending === "new" || !idea.pending) && (
        <details className="plan" open={idea.pending === "new"}>
          <summary>{idea.hasPlan ? "Detailed plan" : "No detailed plan saved"}</summary>
          {idea.hasPlan && <pre className="plan-text">{detail?.plan ?? "Loading."}</pre>}
        </details>
      )}
      {idea.pending && (
        <div className="why-actions">
          <button type="button" className="primary" onClick={() => run(resolveIdea(idea.id, true, idea.pending!), `Accepted: ${idea.name}`)}>
            Accept
          </button>
          <button
            type="button"
            onClick={() => {
              if (confirmReject(idea)) run(resolveIdea(idea.id, false, idea.pending!), `Rejected: ${idea.name}`);
            }}
          >
            Reject
          </button>
        </div>
      )}
    </div>
  );
}

const LINK_STATUS_LABEL: Record<IdeaLinkStatus, string> = {
  proposed: "Proposed",
  approved: "Approved",
  revoked: "Revoked",
};

function canonicalEdgeKeyClient(a: string, b: string): string {
  return a < b ? `${a}::${b}` : `${b}::${a}`;
}

/** Same-workstream undirected collab links for one idea, with user approval/revocation controls. */
function CollabLinksSection({ idea }: { idea: IdeaView }) {
  const { props, selectNode, openEdgeActivity, run } = useContext(Ctx)!;
  const { ws, ideas, allAgents, now } = props;
  const wsLinks = (props.ideaLinks ?? []).filter((l) => l.workstreamId === ws.id);
  const myLinks = wsLinks.filter((l) => l.ideaAId === idea.id || l.ideaBId === idea.id);
  const targets = eligibleCollabTargets(idea, ideas, wsLinks);
  const ideaById = new Map(ideas.map((i) => [i.id, i]));
  const [targetId, setTargetId] = useState("");
  const [rationale, setRationale] = useState("");
  const parentEdgeKey = canonicalEdgeKeyClient(idea.id, idea.parentId ?? ws.id);

  return (
    <div className="idea-section collab-links-section">
      <span className="idea-section-label">Links with other agents</span>
      <span className="sub">
        An agent and the agents directly under it can always read each other’s context and leave each other messages. A link lets two others do the same.{" "}
        <button
          type="button"
          className="link"
          onClick={() => openEdgeActivity(parentEdgeKey)}
        >
          Messages with the one above
        </button>
      </span>
      {myLinks.length > 0 && (
        <ul className="collab-link-list">
          {myLinks.map((link) => {
            const peerId = link.ideaAId === idea.id ? link.ideaBId : link.ideaAId;
            const peer = ideaById.get(peerId);
            const peerName = peer?.name ?? peerId.slice(0, 8);
            const actorLabel =
              link.status === "proposed" && link.proposedBy
                ? `proposed by ${byName(link.proposedBy, allAgents)}${link.proposedAt ? ` · ${ago(link.proposedAt, now)}` : ""}`
                : link.status === "approved" && link.approvedAt
                  ? `approved ${ago(link.approvedAt, now)}`
                  : link.status === "revoked" && link.revokedAt
                    ? `revoked ${ago(link.revokedAt, now)}`
                    : null;
            return (
              <li key={link.id} className={`collab-link-item is-${link.status}`}>
                <div className="collab-link-head">
                  <button
                    type="button"
                    className="link collab-peer-btn"
                    title={`Inspect "${peerName}"`}
                    onClick={() => selectNode(peerId)}
                  >
                    {peerName}
                  </button>
                  <span className={`idea-status-chip collab-chip-${link.status}`}>
                    {LINK_STATUS_LABEL[link.status]}
                  </span>
                </div>
                {link.rationale && <div className="collab-link-rationale">{link.rationale}</div>}
                {actorLabel && <div className="finding-meta">{actorLabel}</div>}
                <div className="collab-link-actions">
                  <button
                    type="button"
                    className="link"
                    onClick={() => openEdgeActivity(canonicalEdgeKeyClient(link.ideaAId, link.ideaBId))}
                  >
                    Activity
                  </button>
                  {link.status === "proposed" && (
                    <>
                      <button
                        type="button"
                        className="primary"
                        onClick={() => run(approveIdeaLink(link.id, link.revision), `Approved link with "${peerName}"`)}
                      >
                        Approve
                      </button>
                      <button
                        type="button"
                        onClick={() => run(revokeIdeaLink(link.id, link.revision), `Rejected link with "${peerName}"`)}
                      >
                        Reject
                      </button>
                    </>
                  )}
                  {link.status === "approved" && (
                    <button
                      type="button"
                      className="link"
                      onClick={() => run(revokeIdeaLink(link.id, link.revision), `Revoked link with "${peerName}"`)}
                    >
                      Revoke
                    </button>
                  )}
                  {link.status === "revoked" && (
                    <>
                      <button
                        type="button"
                        className="link"
                        onClick={() => run(approveIdeaLink(link.id, link.revision), `Re-approved link with "${peerName}"`)}
                      >
                        Re-approve
                      </button>
                      <button
                        type="button"
                        className="link"
                        onClick={() => run(deleteIdeaLink(link.id, link.revision), `Removed link with "${peerName}"`)}
                      >
                        Remove
                      </button>
                    </>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {idea.pending !== "new" && targets.length > 0 && (
        <form
          className="collab-link-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (!targetId) return;
            const peerName = ideaById.get(targetId)?.name ?? targetId.slice(0, 8);
            void createIdeaLink(idea.id, targetId, rationale.trim() || undefined).then(
              () => {
                props.flash(`Linked with "${peerName}"`);
                setTargetId("");
                setRationale("");
              },
              (err: unknown) => props.flash(err instanceof Error ? err.message : String(err), true),
            );
          }}
        >
          <select
            className="idea-select"
            aria-label="Link with another agent"
            value={targetId}
            onChange={(e) => setTargetId(e.target.value)}
          >
            <option value="">Link with another agent…</option>
            {targets.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
              </option>
            ))}
          </select>
          {targetId && (
            <div className="ws-new">
              <input
                value={rationale}
                maxLength={500}
                placeholder="Optional note (why linked)"
                aria-label="Collab link rationale"
                onChange={(e) => setRationale(e.target.value)}
              />
              <button type="submit" className="idea-btn">
                Link
              </button>
            </div>
          )}
        </form>
      )}
    </div>
  );
}
