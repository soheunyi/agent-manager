import type { AgentView, WorkstreamView } from "../../shared/types.ts";
import type { WorkstreamActions } from "./Following.tsx";
import { addWorkstreamThread, patchWorkstream } from "./api.ts";
import { eligibleThreadCandidates, formatThreadOption } from "./threadCandidates.ts";

type Props = {
  ws: WorkstreamView;
  workstreams?: readonly WorkstreamView[];
  agents: readonly AgentView[];
} & (
  | { actions: Pick<WorkstreamActions, "setMain" | "addThread"> }
  | { run: (p: Promise<unknown>, ok: string) => void }
);

export function MainPicker(props: Props) {
  const { ws, agents, workstreams = [ws] } = props;
  const attach = "actions" in props;
  const managed = ws.workerRouting?.mode === "server";
  const linked = attach && !managed ? new Set(workstreams.flatMap(w => w.threadIds)) : null;
  const candidates = eligibleThreadCandidates(null, ws.mainId, ws,
    linked ? agents.filter(a => !linked.has(a.id)) : agents, workstreams);
  function select(id: string) {
    const thread = candidates.find(a => a.id === id);
    if (!thread) return;
    if ("actions" in props) {
      if (managed) props.actions.setMain(ws.id, thread);
      else props.actions.addThread(ws.id, thread);
      return;
    }
    const change = () => patchWorkstream(ws.id, { mainAgentId: thread.id });
    props.run(managed ? change() : addWorkstreamThread(ws.id, thread.id).then(change),
      `Main is now “${thread.title}”`);
  }
  return (
    <select className={attach ? "ws-pick attach-main" : "idea-select"} value=""
      aria-label={attach ? `Attach Main chat to ${ws.name}` : "Change Main"}
      onClick={attach ? event => event.stopPropagation() : undefined}
      onChange={event => select(event.target.value)}>
      <option value="">{attach ? "Attach Main chat…" : ws.mainId ? "Change Main to another thread…" : "Set Main…"}</option>
      {candidates.map(a => <option key={a.id} value={a.id}>{formatThreadOption(a)}</option>)}
      {!candidates.length && <option disabled>Open a new chat to attach it here</option>}
    </select>
  );
}
