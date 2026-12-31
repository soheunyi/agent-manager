import type { Snapshot, WorkstreamView } from "../shared/types.ts";
import type { localIdeaService } from "./localIdeaService.ts";

type Routing = NonNullable<WorkstreamView["workerRouting"]>;

// A read-only description for Main. The request handler still rechecks
// the owner, generation and proof from the originating desktop turn.
export function describeRouting(ws: WorkstreamView, s: Snapshot,
    service?: Pick<ReturnType<typeof localIdeaService>, "admit" | "owners">,
    draining = false): Routing {
  if (!service) return { mode: "server", state: "unavailable", managed: false, reason: "disabled", eligibleIdeas: [] };
  if (draining) return { mode: "server", state: "draining", managed: true, reason: "draining", eligibleIdeas: [] };
  const unavailable = (reason: NonNullable<Routing["reason"]>): Routing =>
    ({ mode: "server", state: "unavailable", managed: true, reason, eligibleIdeas: [] });
  try {
    const herdrOk = s.health.some(h => h.source === "herdr" && h.ok);
    const registryOk = s.health.some(h => h.source === "registry" && h.ok);
    if (!herdrOk) return unavailable("herdr-disconnected");
    if (!registryOk || !service.admit(ws.id)) return unavailable("recovering");
    const eligibleIdeas = [];
    for (const idea of s.ideas ?? []) {
      if (idea.workstreamId !== ws.id) continue;
      const owner = service.owners.byIdea(idea.id);
      if (owner?.workstream === ws.id) eligibleIdeas.push({ idea: idea.id, agent: owner.agent,
        thread: owner.threadId, generation: owner.generation });
    }
    eligibleIdeas.sort((a, b) => a.idea.localeCompare(b.idea));
    return {
      mode: "server",
      state: eligibleIdeas.length ? "active" : "no-eligible-idea",
      managed: true,
      reason: eligibleIdeas.length ? "ready" : "no-eligible-idea",
      eligibleIdeas,
    };
  } catch { return unavailable("recovering"); }
}
