import type { AgentView, WorkstreamView } from "../../shared/types.ts";
import { addWorkstreamThread, patchWorkstream } from "./api.ts";
import { eligibleThreadCandidates, formatThreadOption } from "./threadCandidates.ts";

export function MainPicker({ ws, agents, workstreams = [ws], run }: {
  ws: WorkstreamView;
  workstreams?: readonly WorkstreamView[];
  agents: readonly AgentView[];
  run: (p: Promise<unknown>, ok: string) => void;
}) {
  const managed = ws.workerRouting?.mode === "server";
  // Never offer another project's Main or threads when setting or changing Main.
  const taken = new Set(
    workstreams.filter(w => w.id !== ws.id).flatMap(w => [w.mainId, ...w.threadIds]).filter((id): id is string => Boolean(id)),
  );
  const candidates = eligibleThreadCandidates(null, ws.mainId, ws, agents.filter(a => !taken.has(a.id)), workstreams);
  function select(id: string) {
    const thread = candidates.find(a => a.id === id);
    if (!thread) return;
    const change = () => patchWorkstream(ws.id, { mainAgentId: thread.id });
    run(managed ? change() : addWorkstreamThread(ws.id, thread.id).then(change),
      `Main is now “${thread.title}”`);
  }
  return (
    <select className="idea-select" value="" aria-label="Change Main" onChange={event => select(event.target.value)}>
      <option value="">{ws.mainId ? "Change Main to another thread…" : "Set Main…"}</option>
      {candidates.map(a => <option key={a.id} value={a.id}>{formatThreadOption(a)}</option>)}
      {!candidates.length && <option disabled>Open a new chat to attach it here</option>}
    </select>
  );
}
