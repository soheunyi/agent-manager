// Idea map (PLAN 4.14): a workstream's tree of research ideas. The workstream is the root.
// The orchestrator writes to it through the skill; the user approves its proposals here and can add
// and change ideas directly. Drawing: React Flow (@xyflow/react) with dagre for the left-to-right layout;
// each node is our own component, so approval buttons and the side panel are plain React.

import "@xyflow/react/dist/style.css";
import dagre from "@dagrejs/dagre";
import { Background, Controls, Handle, Position, ReactFlow, type Edge, type Node as FlowNode, type NodeProps } from "@xyflow/react";
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { IDEA_STATUSES, type AgentView, type FindingView, type IdeaView, type WorkstreamView } from "../../shared/types.ts";
import { orchestratorOf } from "../../shared/following.ts";
import { createIdea, deleteIdea, ideaFindings, patchAgent, patchIdea, resolveIdea, sendIdea, startOrchestrator } from "./api.ts";
import { ago } from "./format.ts";

type Flash = (text: string, bad?: boolean) => void;

/** One map node: an idea, or the workstream root (idea null, id = workstream ID). */
interface MapNode {
  id: string;
  name: string;
  idea: IdeaView | null;
  parentId: string | null;
}

const PENDING_LABEL: Record<string, string> = { new: "new idea", done: "mark done", dropped: "drop" };
const NODE_W = 230;
const NODE_H = 96;

export interface IdeaMapProps {
  ws: WorkstreamView;
  ideas: IdeaView[];
  rootFinding: { text: string; at: number; by: string } | null;
  /** Agents of this workstream (threads and everything below them). */
  members: AgentView[];
  allAgents: AgentView[];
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
function layout(nodes: MapNode[]): Map<string, { x: number; y: number }> {
  const g = new dagre.graphlib.Graph();
  g.setGraph({ rankdir: "LR", nodesep: 18, ranksep: 44 });
  g.setDefaultEdgeLabel(() => ({}));
  for (const n of nodes) g.setNode(n.id, { width: NODE_W, height: NODE_H });
  for (const n of nodes) if (n.parentId) g.setEdge(n.parentId, n.id);
  dagre.layout(g);
  return new Map(nodes.map((n) => {
    const p = g.node(n.id);
    return [n.id, { x: p.x - NODE_W / 2, y: p.y - NODE_H / 2 }];
  }));
}

const APP_SOURCES = new Set(["claude-app", "codex-app", "agy-app"]);

/**
 * The idea's one agent: the app thread you talk to about it. The root's agent is the workstream's Main.
 * Executors and the orchestrator are never idea agents (they work behind the scenes).
 */
function ideaAgent(node: MapNode, ws: WorkstreamView, agents: AgentView[]): AgentView | null {
  if (!node.idea) return agents.find((a) => a.id === ws.mainId) ?? null;
  const linked = agents.filter((a) => a.ideaId === node.id && a.role !== "executor" && a.role !== "orchestrator");
  return linked.find((a) => APP_SOURCES.has(a.source)) ?? linked[0] ?? null;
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
      style={{ width: NODE_W, minHeight: NODE_H }}
      title={idea?.description || node.name}
    >
      <Handle type="target" position={Position.Left} isConnectable={false} />
      <div className="idea-card-head">
        <span className="idea-name">{node.name}</span>
        {idea && <span className={`istatus s-${idea.status}`}>{idea.status}</span>}
      </div>
      {idea?.pending && (
        <div className="pending-actions nodrag" onClick={(e) => e.stopPropagation()}>
          <span className="pill p-blocked">{PENDING_LABEL[idea.pending]}?</span>
          <button type="button" className="link" onClick={() => ctx.run(resolveIdea(idea.id, true, idea.pending!), `Accepted: ${node.name}`)}>
            Accept
          </button>
          <button type="button" className="link" onClick={() => ctx.run(resolveIdea(idea.id, false, idea.pending!), `Rejected: ${node.name}`)}>
            Reject
          </button>
        </div>
      )}
      <div className="idea-agents nodrag" onClick={(e) => e.stopPropagation()}>
        {agent ? (
          <>
            <span className={`kind s-${agent.status}`} title={`${agent.title} · ${agent.status}`}>
              {node.idea ? "" : "Main · "}
              {agent.kind} · {agent.status}
            </span>
            {ctx.props.renderOpen(agent)}
          </>
        ) : (
          <span className="sub">no thread yet</span>
        )}
      </div>
      {finding && (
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
  const nodes = useMemo(() => mapNodes(ws, ideas), [ws, ideas]);
  const { flowNodes, edges, height } = useMemo(() => {
    const pos = layout(nodes);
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
    const bottom = Math.max(...[...pos.values()].map((p) => p.y + NODE_H));
    return { flowNodes, edges, height: Math.min(520, Math.max(160, bottom * 0.9 + 40)) };
  }, [nodes]);
  const orch = orchestratorOf(members);
  const orchCount = members.filter((a) => a.role === "orchestrator" && !a.stopped).length;
  const pending = ideas.filter((i) => i.pending).length;
  const [open, setOpen] = useState<string | null>(null);
  const [kind, setKind] = useState("claude");
  const [starting, setStarting] = useState(false);
  const run = (p: Promise<unknown>, ok: string) =>
    p.then(() => flash(ok)).catch((err: unknown) => flash(err instanceof Error ? err.message : String(err), true));
  const openNode = nodes.find((n) => n.id === open) ?? null;

  return (
    <div className="ideas">
      <div className="workers-head">
        <span>
          Ideas ({ideas.length}){pending > 0 && <span className="pill p-blocked"> {pending} to approve</span>}
        </span>
        <span className="links">
          {orch && orch.herdr && !orch.stopped ? (
            <span className="sub" title="The orchestrator takes care of all ideas; only it writes to this map">
              Orchestrator: {orch.title}
              {orch.stopped ? " (stopped)" : ""}
              {orchCount > 1 && (
                <span className="s-blocked" title="A workstream has one orchestrator. Set the others' role to something else.">
                  {" "}· {orchCount} orchestrators, keep one
                </span>
              )}
            </span>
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
          <div className="idea-canvas" style={{ height }}>
            <ReactFlow
              nodes={flowNodes}
              edges={edges}
              nodeTypes={NODE_TYPES}
              onNodeClick={(_e, n) => setOpen(open === n.id ? null : n.id)}
              onPaneClick={() => setOpen(null)}
              // Fit, but never below a readable zoom. A map wider than the pane starts at the root
              // (left edge) and scrolls by dragging the canvas.
              onInit={(rf) =>
                requestAnimationFrame(() => {
                  void rf.fitView({ padding: 0.1, maxZoom: 1, minZoom: 0.75 }).then(() => {
                    const vp = rf.getViewport();
                    if (vp.x < 12) void rf.setViewport({ ...vp, x: 12 });
                  });
                })
              }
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
  const { allAgents, now, renderOpen, ws } = props;
  const idea = node.idea;
  const agent = ideaAgent(node, ws, allAgents);
  const threads = allAgents
    .filter((a) => a.id && APP_SOURCES.has(a.source) && a.id !== agent?.id && a.role !== "executor" && a.role !== "orchestrator")
    .sort((x, y) => (y.lastActivityAt ?? 0) - (x.lastActivityAt ?? 0))
    .slice(0, 60);
  const [findings, setFindings] = useState<FindingView[] | null>(null);
  const [name, setName] = useState(node.name);
  const [desc, setDesc] = useState(idea?.description ?? "");
  const [sub, setSub] = useState("");
  useEffect(() => {
    ideaFindings(node.id)
      .then(setFindings)
      .catch(() => setFindings([]));
  }, [node.id, idea?.latestFinding?.at, props.rootFinding?.at]);
  return (
    <div className="panel idea-panel" onClick={(e) => e.stopPropagation()}>
      <div className="idea-section idea-panel-head">
        <strong>{node.name}</strong>
        <button type="button" className="link" onClick={onClose}>
          Close
        </button>
      </div>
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
              onClick={() => run(deleteIdea(idea.id), `Deleted: ${node.name}`)}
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
                {t.title.slice(0, 60)} · {t.kind}
              </option>
            ))}
          </select>
        ) : (
          <span className="sub">Change Main on the workstream's thread list.</span>
        )}
      </div>
      <div className="idea-section">
        <strong>Findings</strong>
        {findings === null ? (
          <p className="empty small">Loading.</p>
        ) : findings.length === 0 ? (
          <p className="empty small">No findings yet. The orchestrator posts them through the skill.</p>
        ) : (
          <ul className="findings">
            {findings.map((f) => (
              <li key={`${f.at}-${f.text.slice(0, 20)}`}>
                {f.text} <span className="sub">· {byName(f.by, allAgents)} · {ago(f.at, now)}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
