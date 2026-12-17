import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { join } from "node:path";
import { homedir } from "node:os";
import { usageReport } from "../server/tokenUsage.ts";

const { values } = parseArgs({ options: {
  hours: { type: "string", default: "24" },
  until: { type: "string" },
  json: { type: "boolean" },
  workstream: { type: "string" },
} });
const until = values.until === undefined ? Date.now() : Date.parse(values.until);
const span = Number(values.hours) * 3_600_000;
if (!Number.isSafeInteger(span) || span <= 0 || !Number.isFinite(until) || until < span*2)
  throw Error("Use --hours with a positive number and --until with an ISO timestamp.");

const registry = process.env.AM_REGISTRY ?? join(homedir(), ".config", "agent-manager", "registry.db");
const names = new Map<string,string>();
try {
  const source = new DatabaseSync(registry, { readOnly: true });
  try {
    for (const row of source.prepare("SELECT id,name FROM workstreams").all())
      names.set(String(row.id), String(row.name));
  } finally { source.close(); }
} catch { /* A detached report can still show workstream IDs. */ }
let db: DatabaseSync;
try { db = new DatabaseSync(registry + ".usage.db", { readOnly: true }); }
catch { throw Error("No readable token usage database. Check the server version, profile and AM_TOKEN_USAGE."); }
try {
  db.exec("BEGIN");
  const windows = [until-span,until].map(end => ({
    from: new Date(end-span).toISOString(), until: new Date(end).toISOString(),
    rows: usageReport(db,end-span,end)
      .filter(r => !values.workstream || r.ws===values.workstream || names.get(String(r.ws))===values.workstream)
      .map(r => ({ ...r, ws:r.ws, workstream:names.get(String(r.ws)) ?? r.ws })),
  }));
  if (values.json) console.log(JSON.stringify(windows,null,2));
  else {
    console.log("Observed tokens only. A dash means unavailable. Minutes count snapshots by minute, not time working.");
    for (const w of windows) {
      console.log("\n" + w.from + " to " + w.until + " (exclusive)");
      if (!w.rows.length) console.log("No observations for this period.");
      else console.table(w.rows.map(({ws,workstream,...row})=>({
        workstream,...Object.fromEntries(Object.entries(row).map(([k,v])=>[k,v ?? "-"])),
      })));
    }
  }
} finally { db.close(); }
