import type { Snapshot, WorkstreamView } from "../shared/types.ts";
import type { localIdeaService } from "./localIdeaService.ts";

type Routing = NonNullable<WorkstreamView["workerRouting"]>;
type WorkerStatus = NonNullable<WorkstreamView["workerStatus"]>;

// A read-only description for Main. The request handler still rechecks
// the owner, generation and proof from the originating desktop turn.
export function describeRouting(ws: WorkstreamView, s: Snapshot,
    service?: Pick<ReturnType<typeof localIdeaService>, "admit" | "owners">,
    draining = false): Routing {
  const unavailable: Routing = { mode: "server", state: "unavailable", eligibleIdeas: [] };
  if (!service) return unavailable;
  if (draining) return { mode: "server", state: "draining", eligibleIdeas: [] };
  try {
    if (!service.admit(ws.id) || !["registry", "herdr"].every(source => s.health.some(h => h.source === source && h.ok)))
      return unavailable;
    const eligibleIdeas = [];
    for (const idea of s.ideas ?? []) {
      if (idea.workstreamId !== ws.id) continue;
      const owner = service.owners.byIdea(idea.id);
      if (owner?.workstream === ws.id) eligibleIdeas.push({ idea: idea.id, agent: owner.agent,
        thread: owner.threadId, generation: owner.generation });
    }
    eligibleIdeas.sort((a, b) => a.idea.localeCompare(b.idea));
    return { mode: "server", state: eligibleIdeas.length ? "active" : "no-eligible-idea", eligibleIdeas };
  } catch { return unavailable; }
}

/** Companion status separating disabled non-worker projects from configured projects during outages or recovery. */
export function describeWorkerStatus(ws: WorkstreamView, s: Snapshot,
    service?: Pick<ReturnType<typeof localIdeaService>, "admit" | "owners">,
    draining = false): WorkerStatus {
  if (!service) return { managed: false, reason: "disabled" };
  if (draining) return { managed: true, reason: "draining" };
  try {
    const herdrOk = s.health.some(h => h.source === "herdr" && h.ok);
    const registryOk = s.health.some(h => h.source === "registry" && h.ok);
    if (!herdrOk) return { managed: true, reason: "herdr-disconnected" };
    if (!registryOk || !service.admit(ws.id)) return { managed: true, reason: "recovering" };
    const hasEligible = (s.ideas ?? []).some(idea =>
      idea.workstreamId === ws.id && service.owners.byIdea(idea.id)?.workstream === ws.id);
    return { managed: true, reason: hasEligible ? "ready" : "no-eligible-idea" };
  } catch { return { managed: true, reason: "recovering" }; }
}
