import type { AgentView } from "../shared/types.ts";
import { canBeServerMain } from "../shared/following.ts";
import { primaryIdeaThread } from "./localIdeaProfile.ts";
import { RegistryError, type Registry } from "./registry.ts";
import { isReviewProject } from "./reviewProject.ts";

function applyAtomicMainChange(
  registry: Registry,
  ws: string,
  id: string,
  agents: readonly AgentView[],
  namePatch?: { name: unknown },
) {
  if (!registry.getWorkstream(ws)) throw new RegistryError(404, "unknown workstream");
  const candidate = agents.find(a => a.id === id);
  if (!candidate || !canBeServerMain(candidate) ||
      (candidate.source === "codex-app" && !primaryIdeaThread(candidate.app!.id))) {
    throw new RegistryError(409, "Choose an available top-level Desktop chat without an Idea");
  }
  const db = registry.getDatabase();
  db.exec("BEGIN IMMEDIATE");
  try {
    const row = registry.get(id);
    const membership = registry.workstreamOf(id);
    if (!row || row.ended_at !== null || row.parent_id || row.source !== candidate.source ||
        row.external_id !== candidate.app!.id || !["user-interface", "unassigned"].includes(row.role) ||
        (membership !== null && membership !== ws) || registry.agentIdeas().has(id) ||
        db.prepare("SELECT 1 FROM dispatch_workers WHERE agent_id=?").get(id) ||
        db.prepare("SELECT 1 FROM workstreams WHERE id != ? AND (main_agent_id=? OR coordinator_id=?)").get(ws, id, id)) {
      throw new RegistryError(409, "This chat is no longer available as Main. Refresh and choose another chat.");
    }
    registry.addThread(ws, id);
    const updated = registry.updateWorkstream(ws, { ...(namePatch ?? {}), mainAgentId: id });
    db.exec("COMMIT");
    return updated;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

// A single PATCH joins an unassigned Desktop thread and makes it Main.
// Never move a thread out of another workstream or invalidate an Idea pin.
export function changeServerMain(registry: Registry, ws: string, body: Record<string, unknown>,
    agents: readonly AgentView[], active: boolean) {
  const id = body.mainAgentId;
  if (!active || Object.keys(body).length !== 1 || typeof id !== "string" || !id) {
    throw new RegistryError(409, "Only a Main replacement is allowed in active server mode");
  }
  return applyAtomicMainChange(registry, ws, id, agents);
}

/**
 * Sets or replaces Main for a non-worker local project in one atomic PATCH without stealing
 * another project's Main or threads. Preserves original membership and Main on any failure.
 */
export function changeLocalMain(registry: Registry, ws: string, body: Record<string, unknown>,
    agents: readonly AgentView[]) {
  const id = body.mainAgentId;
  if (typeof id !== "string" || !id) {
    throw new RegistryError(400, "mainAgentId must be a non-empty agent ID");
  }
  return applyAtomicMainChange(registry, ws, id, agents, "name" in body ? { name: body.name } : undefined);
}

/** Renames an active project. Its workers and reviews depend on the stored name, so only the two names of the review
 * project can replace each other, and only while no other project has one of them. */
export function renameServerProject(registry: Registry, ws: string, value: unknown, active: boolean) {
  const name = typeof value === "string" ? value.trim() : "";
  const db = registry.getDatabase();
  db.exec("BEGIN IMMEDIATE");
  try {
    const rows = db.prepare("SELECT id,name FROM workstreams").all().filter(row => isReviewProject(row.name));
    if (!active || !isReviewProject(name) || !rows.some(row => row.id === ws))
      throw new RegistryError(409, "This project has active workers, so it keeps its name. Only Agent Manager and Project Atlas can replace each other.");
    if (rows.length !== 1)
      throw new RegistryError(409, "Another project is named Agent Manager or Project Atlas. Rename that one first.");
    const updated = registry.updateWorkstream(ws, { name });
    db.exec("COMMIT");
    return updated;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
