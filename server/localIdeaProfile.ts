import { agySession } from "./agyIdea.ts";
import { claudeSession } from "./claudeIdea.ts";
import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CODEX_APP_ORIGINATORS } from "./sources/codexApp.ts";
import { matchesMember, type reserveModeAwareService } from "./registryWriter.ts";
import type { Registry } from "./registry.ts";
import type { LocalPolicy } from "./ideaOwnership.ts";

// A primary desktop record establishes eligibility only. Each request still
// requires a native command proof, and the chat needs an explicit owner pin.
export function primaryIdeaThread(threadId: string) {
  const home = join(homedir(), ".codex");
  if (process.env.CODEX_HOME !== undefined && resolve(process.env.CODEX_HOME) !== home) return false;
  if (!threadId.trim() || threadId.includes("\0")) return false;
  const path = join(home, "state_5.sqlite");
  try {
    const parent = lstatSync(home);
    const file = lstatSync(path);
    if (!parent.isDirectory() || !file.isFile() || file.nlink !== 1 ||
        file.uid !== process.getuid?.() || parent.uid !== file.uid) return false;
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      db.exec("PRAGMA trusted_schema=OFF");
      return db.prepare(`SELECT 1 FROM threads t WHERE t.id=? AND t.archived=0
        AND t.originator IN (?,?) AND t.thread_source='user'
        AND NOT EXISTS (SELECT 1 FROM thread_spawn_edges e WHERE e.child_thread_id=t.id)
        LIMIT 2`).all(threadId, ...CODEX_APP_ORIGINATORS).length === 1;
    } finally { db.close(); }
  } catch { return false; }
}

// Bind runtime lookups to the original machine-local writer and registry.
// A new service must obtain a fresh reservation. No CLI or request can
// enable this by supplying a workstream name or an agent ID.
export function localIdeaProfile(reservation: ReturnType<typeof reserveModeAwareService>,
    registry: Registry): LocalPolicy {
  const { db: writer, mode } = reservation;
  if (!mode || (mode.phase !== "active" && mode.phase !== "draining"))
    throw Error("Local Idea profile unavailable");
  const db = registry.getDatabase();
  const base = join(homedir(), ".config", "agent-manager");
  const original = join(base, "registry.db");
  const authority = join(base, "writer", "authority.db");
  const identity = (path: string) => {
    const s = lstatSync(path, { bigint: true });
    if (!s.isFile() || s.nlink !== 1n || s.uid !== BigInt(process.getuid!())) throw Error("Invalid local database");
    return s.dev + ":" + s.ino;
  };
  const lock = identity(authority);
  const same = (db: DatabaseSync, file: string) => {
    const path = db.location();
    return !!path && identity(path) === identity(file);
  };
  const { instance, generation, workstream, phase, coordinator, session, pane } = mode;
  function enabledLocal(ws: string) {
    try {
      const member = mode!.members?.find(m=>m.workstream === ws);
      if ((workstream !== ws && !member) || !writer.isOpen || !writer.isTransaction || !db.isOpen ||
          identity(original) !== mode!.registry || identity(authority) !== lock ||
          !same(writer, authority) || !same(db, original) || process.env.AM_REGISTRY !== undefined ||
          process.env.AM_HUB_MODE === "1" || process.env.AM_HUB_WORKSTREAMS_SHA256 !== undefined ||
          lstatSync(join(base, "hub", "workstreams"), { throwIfNoEntry: false })) return false;
      return !!writer.prepare(`SELECT 1 FROM local_dispatch_mode WHERE instance=? AND workstream=?
        AND generation=? AND phase=? AND registry=? AND coordinator=? AND session=? AND pane=?`)
        .get(instance, workstream, generation, phase, mode!.registry, coordinator, session, pane) &&
        !!db.prepare(`SELECT 1 FROM workstreams w JOIN agents a ON w.coordinator_id=a.id
          WHERE w.id=? AND a.id=? AND a.source='herdr' AND a.agent_session=? AND a.pane_id=?`)
          .get(workstream, coordinator, session, pane) && (!member || matchesMember(db,member));
    } catch { return false; }
  }
  if (!enabledLocal(workstream)) throw Error("Mismatched local Idea profile");
  return Object.freeze({ instance, enabledLocal, agy:agySession,claude: (id:string)=>enabledLocal(workstream) && !!claudeSession(id), primary: (thread: string, agent: string) => {
    if (!enabledLocal(workstream)) return false;
    const row = registry.get(agent);
    return !!row && row.source === "codex-app" && row.external_id === thread &&
      row.ended_at === null && primaryIdeaThread(thread);
  } });
}
