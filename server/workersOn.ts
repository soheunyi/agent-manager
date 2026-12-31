// Turns on workers for one workstream while the server is stopped. This wraps the
// existing operator steps and refuses any state it cannot check by itself.
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { resolvePrAutomationConfig } from "./prAutomationConfig.ts";
import { isReviewProject } from "./reviewProject.ts";
import { inspectStoppedMode } from "./registryWriter.ts";
import { trialOperator, UNSETTLED } from "./trialOperator.ts";

export interface WorkersOn { workstream: string; changed: boolean }

const GUIDE = "Follow docs/local-idea-trial.md instead.";

function read<T>(fn: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(join(homedir(), ".config", "agent-manager", "registry.db"), { readOnly: true });
  try {
    db.exec("PRAGMA trusted_schema=OFF");
    return fn(db);
  } finally { db.close(); }
}

function stopped() {
  try { return inspectStoppedMode(); }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT")
      throw Error("No Agent Manager data yet. Run npm start, create a workstream, then stop the server.");
    if (/already active/.test(String(err)))
      throw Error("The server is running. Stop it with Ctrl-C in its terminal, then run this again.");
    throw err;
  }
}

function choose(name?: string) {
  const rows = read(db => db.prepare("SELECT id,name FROM workstreams ORDER BY name").all()) as { id: string; name: string }[];
  const names = rows.map(r => `  ${r.name}`).join("\n");
  if (!rows.length) throw Error("No workstream yet. Run npm start and create one on the Workstreams tab, then stop the server.");
  const found = name === undefined ? rows : rows.filter(r => r.name === name);
  if (found.length === 1) return found[0]!;
  if (name === undefined) throw Error(`Name one workstream:\n${names}`);
  throw Error(found.length ? `Two workstreams are named "${name}". Rename one first.` : `No workstream is named "${name}". Your workstreams:\n${names}`);
}

export function workersOn(name?: string): WorkersOn {
  const { mode, epoch } = stopped();
  const { id: workstream, name: project } = choose(name);
  const members = mode ? [mode, ...(mode.members ?? [])] : [];
  if (mode?.phase === "active" && members.some(m => m.workstream === workstream)) return { workstream: project, changed: false };
  // That workstream also owns pull request review, whose open work this command cannot settle,
  // unless developer PR automation has been explicitly disabled.
  const prConfig = resolvePrAutomationConfig();
  const reviewModeOff = prConfig.source === "config" && !prConfig.enabled;
  const reviewer = reviewModeOff ? undefined : [project, ...members.map(m => m.project)].find(isReviewProject);
  if (reviewer)
    throw Error(`This setup includes the "${reviewer}" workstream, which also reviews pull requests. ${GUIDE}`);
  if (mode?.phase === "draining" || (mode?.phase === "staged" && mode.workstream !== workstream))
    throw Error(`An earlier change to "${mode.project}" is unfinished. ${GUIDE}`);

  // Runs under the writer lock, before each change commits.
  const operator = trialOperator((_next, operation) => {
    // Idle workers of a workstream that is already on may stay open.
    const open = read(db => operation === "extend"
      ? db.prepare("SELECT 1 FROM dispatch_workers WHERE closed_at IS NULL AND workstream_id=?").get(workstream)
      : db.prepare("SELECT 1 FROM dispatch_workers WHERE closed_at IS NULL").get());
    if (open) throw Error(`Workers from an earlier setup are still open. ${GUIDE}`);
    return true;
  });
  if (mode?.phase === "active") {
    try { operator.extend(mode, { workstream, project }, []); }
    catch (err) {
      if (err instanceof Error && err.message === UNSETTLED)
        throw Error("Workers are still busy or have results to deliver. Run npm start, let them finish, then try again. If this repeats, follow docs/local-idea-trial.md.");
      throw err;
    }
  } else operator.activate(mode ?? operator.stage({ workstream }, epoch), []);
  return { workstream: project, changed: true };
}
