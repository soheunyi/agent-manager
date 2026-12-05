// Idea map (PLAN 4.14): a workstream's tree of research ideas. The workstream is the root.
// The orchestrator writes to it through the skill; the user approves its proposals here and can add
// and change ideas directly. Drawing: React Flow (@xyflow/react) with dagre for the left-to-right layout;
// each node is our own component, so approval buttons and the side panel are plain React.

import "@xyflow/react/dist/style.css";
import dagre from "@dagrejs/dagre";
import { Background, Controls, Handle, Position, ReactFlow, type Edge, type Node as FlowNode, type NodeProps, type ReactFlowInstance } from "@xyflow/react";
import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { IDEA_STATUSES, type AgentView, type BoardSeatView, type FindingView, type IdeaDetail, type IdeaView, type MessageView, type WorkstreamView } from "../../shared/types.ts";
import { isHiddenHelper } from "../../shared/following.ts";
import { addWorkstreamThread, createIdea, deleteIdea, getIdea, ideaFindings, listMessages, openAgent, patchAgent, patchIdea, patchWorkstream, resolveIdea, sendIdea, startOrchestrator } from "./api.ts";
import { ago } from "./format.ts";
import { APP_SOURCES, eligibleThreadCandidates, formatThreadOption } from "./threadCandidates.ts";

type Flash = (text: string, bad?: boolean) => void;

/** One map node: an idea, or the workstream root (idea null, id = workstream ID). */
interface MapNode {
  id: string;
  name: string;
  idea: IdeaView | null;
  parentId: string | null;
}

const PENDING_LABEL: Record<string, string> = { new: "new idea", done: "mark done", dropped: "drop" };

/**
 * Rejecting a proposed new idea deletes it with its reason and plan, so ask first. Rejecting a proposed
 * "done" or "dropped" only keeps the idea as it is, so it needs no question.
 */
function confirmReject(idea: IdeaView): boolean {
  if (idea.pending !== "new") return true;
  return window.confirm(
    `Reject the proposed idea "${idea.name}"?\n\nIt is deleted with the reason and plan the orchestrator saved for it. This cannot be undone.`,
  );
}
const NODE_W = 270;
/**
 * A card's height from what it shows (head, pending row, agent row, two-line reason or finding), so the
 * layout leaves room for each card and cards never overlap.
 */
function nodeHeight(n: MapNode, rootFinding: boolean): number {
  const i = n.idea;
  let h = 22 + 20 + 24; // padding, head, agent row
  if (i?.pending) h += 24 + 38; // pending row + reason (two lines)
  else if (i ? i.latestFinding : rootFinding) h += 38; // finding (two lines)
  return h;
}

export interface IdeaMapProps {
  ws: WorkstreamView;
  ideas: IdeaView[];
  rootFinding: { text: string; at: number; by: string } | null;
  /** Agents of this workstream (threads and everything below them). */
  members: AgentView[];
  allAgents: AgentView[];
  boardSeats?: BoardSeatView[];
  /** All workstreams, so no workstream's orchestrator is offered as a thread. */
  workstreams?: WorkstreamView[];
  now: number;
  flash: Flash;
  renderOpen: (agent: AgentView) => ReactNode;
}

/** Map nodes: the root, then every idea (an idea whose parent is unknown hangs under the root). */
function mapNodes(ws: WorkstreamView, ideas: IdeaView[]): MapNode[] {
  const ids = new Set(ideas.map((i) => i.id));
  return [
    { id: ws.id, name: ws.name, idea: null, parentId: null },
    ...ideas.map((i) => ({ id: i.id, name: i.name, idea: i, parentId: i.parentId && ids.has(i.parentId) ? i.parentId : ws.id })),
  ];
}

/** Left-to-right tree positions from dagre. */
function layout(nodes: MapNode[], rootFinding: boolean): Map<string, { x: number; y: number; h: number }> {
  const g = new dagre.graphlib.Graph();
  g.setGraph({ rankdir: "LR", nodesep: 18, ranksep: 44 });
  g.setDefaultEdgeLabel(() => ({}));
  const heights = new Map(nodes.map((n) => [n.id, nodeHeight(n, rootFinding)]));
  for (const n of nodes) g.setNode(n.id, { width: NODE_W, height: heights.get(n.id)! });
  for (const n of nodes) if (n.parentId) g.setEdge(n.parentId, n.id);
  dagre.layout(g);
  return new Map(nodes.map((n) => {
    const p = g.node(n.id);
    const h = heights.get(n.id)!;
    return [n.id, { x: p.x - NODE_W / 2, y: p.y - h / 2, h }];
  }));
}

/**
 * The idea's one agent: the thread you talk to about it (desktop app or user-linked herdr agent).
 * The root's agent is the workstream's Main. Executors and the orchestrator are never idea agents.
 */
function ideaAgent(node: MapNode, ws: WorkstreamView, agents: AgentView[]): AgentView | null {
  if (!node.idea) return agents.find((a) => a.id === ws.mainId) ?? null;
  const linked = agents.filter(
    (a) => a.ideaId === node.id && a.role !== "executor" && a.role !== "orchestrator" && !isHiddenHelper(a),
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
  open: string | null;
  run: (p: Promise<unknown>, ok: string) => void;
}
const Ctx = createContext<MapContext | null>(null);

type IdeaNodeData = { node: MapNode };

/** One node on the canvas: name, status, pending approval, agents, latest finding. */
function IdeaCard({ data }: NodeProps<FlowNode<IdeaNodeData>>) {
  const ctx = useContext(Ctx)!;
  const { node } = data;
  const idea = node.idea;
  const finding = idea ? idea.latestFinding : ctx.props.rootFinding;
  const agent = ideaAgent(node, ctx.props.ws, ctx.props.allAgents);
  return (
    <div
      className={`idea-card ${idea ? `i-${idea.status}` : "root"} ${idea?.pending === "new" ? "pending" : ""} ${ctx.open === node.id ? "selected" : ""}`}
      style={{ width: NODE_W }}
      title={idea?.description || node.name}
    >
      <Handle type="target" position={Position.Left} isConnectable={false} />
      <div className="idea-card-head">
        <span className="idea-name">{node.name}</span>
        {idea && <span className={`istatus s-${idea.status}`}>{idea.status}</span>}
      </div>
      {idea?.pending && (
        <div className="pending-actions">
          <span className="pill p-blocked">{PENDING_LABEL[idea.pending]}?</span>
          <button
            type="button"
            className="link nodrag"
            onClick={(e) => {
              e.stopPropagation();
              ctx.run(resolveIdea(idea.id, true, idea.pending!), `Accepted: ${node.name}`);
            }}
          >
            Accept
          </button>
          <button
            type="button"
            className="link nodrag"
            onClick={(e) => {
              e.stopPropagation();
              if (confirmReject(idea)) ctx.run(resolveIdea(idea.id, false, idea.pending!), `Rejected: ${node.name}`);
            }}
          >
            Reject
          </button>
        </div>
      )}
      {/* Only the Open button keeps its click; the rest of the row opens the panel like the card. */}
      <div className="idea-agents">
        {agent ? (
          <>
            <span className={`kind s-${agent.status}`} title={`${agent.title} · ${agent.status}`}>
              {node.idea ? "" : "Main · "}
              {agent.kind} · {agent.status}
            </span>
            {agent.queued ? (
              <span className="pill p-queued" title="Messages waiting for this thread to read its inbox.">
                {agent.queued} waiting
              </span>
            ) : null}
            <span className="nodrag" onClick={(e) => e.stopPropagation()}>
              {ctx.props.renderOpen(agent)}
            </span>
          </>
        ) : (
          <span className="sub">no thread yet</span>
        )}
      </div>
      {idea?.pending && (
        <div className={`task why ${idea.pending === "new" ? (idea.rationale ? "" : "missing") : idea.pendingReason ? "" : "missing"}`}>
          {(idea.pending === "new" ? idea.rationale : idea.pendingReason) ?? "No reason given"}
        </div>
      )}
      {finding && !idea?.pending && (
        <div className="task finding" title={`Finding, ${ago(finding.at, ctx.props.now)}`}>
          {finding.text}
        </div>
      )}
      <Handle type="source" position={Position.Right} isConnectable={false} />
    </div>
  );
}

const NODE_TYPES = { idea: IdeaCard };

export function IdeaMap(props: IdeaMapProps) {
  const { ws, ideas, members, flash } = props;
  // Live updates arrive every few seconds with new arrays; rebuild the map only when the ideas change.
  const ideasKey = JSON.stringify([ws.id, ws.name, ideas.map((i) => [i.id, i.parentId, i.name, i.description, i.status, i.pending, i.latestFinding?.at, i.rationale, i.pendingReason, i.hasPlan])]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const nodes = useMemo(() => mapNodes(ws, ideas), [ideasKey]);
  const { flowNodes, edges, height } = useMemo(() => {
    const pos = layout(nodes, !!props.rootFinding);
    const flowNodes: FlowNode<IdeaNodeData>[] = nodes.map((n) => ({
      id: n.id,
      type: "idea",
      position: pos.get(n.id)!,
      data: { node: n },
      draggable: false,
      connectable: false,
    }));
    const edges: Edge[] = nodes
      .filter((n) => n.parentId)
      .map((n) => ({ id: `${n.parentId}->${n.id}`, source: n.parentId!, target: n.id, type: "smoothstep", className: n.idea?.pending === "new" ? "pending" : "" }));
    const bottom = Math.max(...[...pos.values()].map((p) => p.y + p.h));
    // Tall enough to show the whole map at the readable zoom (0.75), up to most of a screen.
    return { flowNodes, edges, height: Math.min(760, Math.max(180, bottom * 0.8 + 48)) };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nodes, !!props.rootFinding]);
  // "The" orchestrator is stored on the workstream (4.15).
  const orch = props.allAgents.find((a) => a.id && a.id === ws.orchestratorId) ?? null;
  const pending = ideas.filter((i) => i.pending).length;
  const [open, setOpen] = useState<string | null>(null);
  const [kind, setKind] = useState("claude");
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState("");
  const [starting, setStarting] = useState(false);
  const run = (p: Promise<unknown>, ok: string) =>
    p.then(() => flash(ok)).catch((err: unknown) => flash(err instanceof Error ? err.message : String(err), true));
  const openNode = nodes.find((n) => n.id === open) ?? null;
  const flow = useRef<ReactFlowInstance<FlowNode<IdeaNodeData>, Edge> | null>(null);
  // Fit the map to the canvas, never below a readable zoom; a wider map starts at the root (left edge).
  const fit = () =>
    requestAnimationFrame(() => {
      const rf = flow.current;
      if (!rf) return;
      void rf.fitView({ padding: 0.1, maxZoom: 1, minZoom: 0.75 }).then(() => {
        const vp = rf.getViewport();
        // Start right of the zoom buttons (bottom left), so they never cover the root.
        if (vp.x < 56) void rf.setViewport({ ...vp, x: 56 });
      });
    });
  // The canvas changes size when the panel opens or closes, and the map changes with the ideas: refit.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => {
    fit();
  }, [openNode?.id, flowNodes.length]);

  return (
    <div className="ideas">
      <div className="workers-head">
        <span className="ideas-title" onClick={(e) => e.stopPropagation()}>
          Ideas ({ideas.length}){pending > 0 && <span className="pill p-blocked"> {pending} to approve</span>}
          {adding ? (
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
              <input autoFocus value={draft} maxLength={120} placeholder="New idea" aria-label="New idea" onChange={(e) => setDraft(e.target.value)} />
              <button type="submit" className="link">Add</button>
              <button type="button" className="link" onClick={() => setAdding(false)}>Cancel</button>
            </form>
          ) : (
            <button type="button" className="link add-idea" onClick={() => setAdding(true)} title="Add an idea under the workstream. For a sub-idea, click its parent on the map.">
              + Add idea
            </button>
          )}
        </span>
        <span className="links">
          {orch && orch.herdr && !orch.stopped ? (
            <button
              type="button"
              className="link orch-open"
              title="Open the orchestrator's session in herdr (it takes care of all ideas; only it writes to this map)"
              onClick={(e) => {
                e.stopPropagation();
                openAgent(orch.id)
                  .then((r) => flash(`Opened: ${r.opened}`))
                  .catch((err: unknown) => flash(err instanceof Error ? err.message : String(err), true));
              }}
            >
              Orchestrator: {orch.title} ↗
            </button>
          ) : (
            <span className="no-orch" onClick={(e) => e.stopPropagation()}>
              {orch ? `Orchestrator ${orch.title} is ${orch.stopped ? "stopped" : "not in herdr"} ·` : "No orchestrator ·"}{" "}
              <select aria-label="Orchestrator kind" value={kind} onChange={(e) => setKind(e.target.value)}>
                <option value="claude">claude</option>
                <option value="codex">codex</option>
                <option value="agy">agy</option>
              </select>{" "}
              <button
                type="button"
                className="link"
                disabled={starting}
                onClick={() => {
                  setStarting(true);
                  startOrchestrator(ws.id, kind)
                    .then((r) => flash(`Opened: ${r.opened}`))
                    .catch((err: unknown) => flash(err instanceof Error ? err.message : String(err), true))
                    .finally(() => setStarting(false));
                }}
              >
                {starting ? "Starting…" : "Start orchestrator"}
              </button>
            </span>
          )}
        </span>
      </div>
      <Ctx.Provider value={{ props, open, run }}>
        <div className={`idea-layout ${openNode ? "with-panel" : ""}`}>
          <div className="idea-canvas" style={{ minHeight: height }}>
            <ReactFlow
              nodes={flowNodes}
              edges={edges}
              nodeTypes={NODE_TYPES}
              onNodeClick={(_e, n) => setOpen(open === n.id ? null : n.id)}
              onPaneClick={() => setOpen(null)}
              onInit={(rf) => {
                flow.current = rf;
                fit();
              }}
              nodesDraggable={false}
              nodesConnectable={false}
              zoomOnScroll={false}
              preventScrolling={false}
              minZoom={0.3}
            >
              <Background gap={20} size={1} />
              <Controls showInteractive={false} />
            </ReactFlow>
          </div>
          {openNode && <IdeaPanel key={openNode.id} node={openNode} onClose={() => setOpen(null)} />}
        </div>
      </Ctx.Provider>
    </div>
  );
}

function IdeaPanel({ node, onClose }: { node: MapNode; onClose: () => void }) {
  const { props, run } = useContext(Ctx)!;
  const { allAgents, boardSeats, now, renderOpen, workstreams, ws } = props;
  const idea = node.idea;
  const agent = ideaAgent(node, ws, allAgents);
  const threads = eligibleThreadCandidates(idea?.id ?? null, agent?.id ?? null, ws, allAgents, boardSeats, workstreams);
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
  return (
    <div className="panel idea-panel" onClick={(e) => e.stopPropagation()}>
      <div className="idea-section idea-panel-head">
        <strong>{node.name}</strong>
        <button type="button" className="link" onClick={onClose}>
          Close
        </button>
      </div>
      {idea && (idea.proposedBy || idea.pending) && (
        <WhySection idea={idea} detail={detail} allAgents={allAgents} now={now} />
      )}
      {waiting.length > 0 && (
        <div className="idea-section">
          <strong>Waiting for this thread ({waiting.length})</strong>
          <span className="sub">The thread gets these with the next prompt you send there.</span>
          <ul className="findings">
            {waiting.map((m) => {
              const sender = m.fromAgentId
                ? (allAgents.find((a) => a.id === m.fromAgentId)?.title ?? "unknown agent")
                : "you";
              return (
                <li key={m.id}>
                  <span className="sub">{sender} · {ago(m.sentAt, now)}:</span> {m.text}
                </li>
              );
            })}
          </ul>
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
            <input value={desc} maxLength={4000} placeholder="what this idea is about" onChange={(e) => setDesc(e.target.value)} />
          </label>
          <div className="actions">
            <button
              type="button"
              onClick={() => {
                // Deleting cannot be undone: ask first, naming what goes with the idea.
                const ok = window.confirm(
                  `Delete the idea "${node.name}"?\n\nIts findings, its reason and plan, and its link to an idea agent are deleted too. This cannot be undone.`,
                );
                if (ok) run(deleteIdea(idea.id), `Deleted: ${node.name}`);
              }}
              title="Only an idea with no sub-ideas can be deleted"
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
          <input value={sub} maxLength={120} placeholder={idea ? "Add a sub-idea" : "Add an idea"} onChange={(e) => setSub(e.target.value)} />
          <button type="submit" className="link">
            Add
          </button>
        </form>
        <button
          type="button"
          className="link"
          title="Sends this idea to the workstream's orchestrator through herdr; it decides who works on it"
          onClick={() => run(sendIdea(node.id), "Sent to the orchestrator")}
        >
          Start work on this (ask the orchestrator)
        </button>
      </div>
      <div className="idea-section">
        <strong>{idea ? "Idea agent" : "Main (the root's agent)"}</strong>
        {agent ? (
          <span className="idea-agent">
            <span>
              {agent.title} · {agent.kind} · {agent.status}
            </span>
            {renderOpen(agent)}
            {idea && (
              <button type="button" className="link" onClick={() => run(patchAgent(agent.id, { ideaId: null }), `Unlinked: ${agent.title}`)}>
                Unlink
              </button>
            )}
          </span>
        ) : (
          <span className="sub">No thread yet. Start one in Claude, Codex or Antigravity, then link it here.</span>
        )}
        {idea ? (
          <select
            aria-label="Set idea agent"
            value=""
            onChange={(e) => {
              const t = threads.find((x) => x.id === e.target.value);
              if (t) run(patchAgent(t.id, { ideaId: idea.id }), `“${t.title}” is now the agent for “${node.name}”`);
            }}
          >
            <option value="">{agent ? "Replace with another thread…" : "Set idea agent…"}</option>
            {threads.map((t) => (
              <option key={t.id} value={t.id}>
                {formatThreadOption(t)}
              </option>
            ))}
          </select>
        ) : (
          <select
            aria-label="Change Main"
            value=""
            onChange={(e) => {
              const t = threads.find((x) => x.id === e.target.value);
              // Main is the root's thread: it joins the workstream (if needed) and becomes Main. Workers keep their parent.
              if (t) run(addWorkstreamThread(ws.id, t.id).then(() => patchWorkstream(ws.id, { mainAgentId: t.id })), `Main is now “${t.title}”`);
            }}
          >
            <option value="">{agent ? "Change Main to another thread…" : "Set Main…"}</option>
            {threads.map((t) => (
              <option key={t.id} value={t.id}>
                {formatThreadOption(t)}
              </option>
            ))}
          </select>
        )}
      </div>
      {!idea && <OrchestratorSection />}
      <div className="idea-section">
        <strong>Findings</strong>
        {findings === null ? (
          <p className="empty small">Loading.</p>
        ) : findings.length === 0 ? (
          <p className="empty small">No findings yet. The orchestrator posts them through the skill.</p>
        ) : (
          <ul className="findings">
            {findings.map((f) => {
              const author = f.by !== "user" ? allAgents.find((a) => a.id === f.by) : undefined;
              return (
                <li key={`${f.at}-${f.text.slice(0, 20)}`}>
                  {f.text} <span className="sub">· {byName(f.by, allAgents)} · {ago(f.at, now)}</span>
                  {author && <span className="finding-open"> {renderOpen(author)}</span>}
                </li>
              );
            })}
          </ul>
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

/** The orchestrator's reason and plan for a proposal, with Accept / Reject while it waits. */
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
        {reason ?? "No reason given. Ask the orchestrator (through the workstream's Main thread) before you accept."}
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

/**
 * The root's panel: the workstream's one orchestrator (4.15), with Open, and a chooser among herdr agents
 * that are not threads. "Start orchestrator" in the map header starts a new one instead.
 */
function OrchestratorSection() {
  const { props, run } = useContext(Ctx)!;
  const { ws, allAgents, renderOpen } = props;
  const orch = allAgents.find((a) => a.id && a.id === ws.orchestratorId) ?? null;
  const choices = allAgents
    .filter((a) => a.id && a.herdr && !a.stopped && a.id !== ws.orchestratorId && !ws.threadIds.includes(a.id) && !isHiddenHelper(a))
    .sort((x, y) => (y.lastActivityAt ?? 0) - (x.lastActivityAt ?? 0));
  return (
    <div className="idea-section">
      <strong>Orchestrator</strong>
      {orch ? (
        <span className="idea-agent">
          <span>
            {orch.title} · {orch.kind} · {orch.stopped ? "stopped" : orch.status}
          </span>
          {renderOpen(orch)}
        </span>
      ) : (
        <span className="sub">None yet. Start one from the map header, or pick a running herdr agent.</span>
      )}
      <select
        aria-label="Set orchestrator"
        value=""
        onChange={(e) => {
          const t = choices.find((x) => x.id === e.target.value);
          if (t) run(patchWorkstream(ws.id, { orchestratorId: t.id }), `“${t.title}” is now the orchestrator`);
        }}
      >
        <option value="">{orch ? "Replace with another herdr agent…" : "Set orchestrator…"}</option>
        {choices.map((t) => (
          <option key={t.id} value={t.id}>
            {t.title.slice(0, 60)} · {t.kind} · {t.herdr!.paneId}
          </option>
        ))}
      </select>
    </div>
  );
}
