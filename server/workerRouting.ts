import type { Snapshot, WorkstreamView } from "../shared/types.ts";
import type { localIdeaService } from "./localIdeaService.ts";

// A read-only description for Main. The request handler still rechecks
// the owner, generation and proof from the originating desktop turn.
export function describeRouting(ws:WorkstreamView, s:Snapshot,
    service?:Pick<ReturnType<typeof localIdeaService>,"admit"|"owners">,
    draining=false): NonNullable<WorkstreamView["workerRouting"]> {
  if (!service) {
    const coord=s.agents.find(a=>a.id===ws.coordinatorId);
    return {mode:"coordinator",state:coord?.herdr?.paneId && !coord.stopped && coord.status!=="stopped"
      ? "active" : "stopped",eligibleIdeas:[]};
  }
  const unavailable:NonNullable<WorkstreamView["workerRouting"]> = {mode:"server",state:"unavailable",eligibleIdeas:[]};
  if (draining) return {mode:"server",state:"draining",eligibleIdeas:[]};
  try {
    if (!service.admit(ws.id) || !["registry","herdr"].every(source=>s.health.some(h=>h.source===source && h.ok)))
      return unavailable;
    const eligibleIdeas=[];
    for (const idea of s.ideas??[]) {
      if (idea.workstreamId!==ws.id) continue;
      const owner=service.owners.byIdea(idea.id);
      if (owner?.workstream===ws.id) eligibleIdeas.push({idea:idea.id,agent:owner.agent,
        thread:owner.threadId,generation:owner.generation});
    }
    eligibleIdeas.sort((a,b)=>a.idea.localeCompare(b.idea));
    return {mode:"server",state:eligibleIdeas.length?"active":"no-eligible-idea",eligibleIdeas};
  } catch { return unavailable; }
}
