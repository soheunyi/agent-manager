import type { DatabaseSync } from "node:sqlite";

// The answers that the earlier PR automation read from a chat. Exact words only, no case folding.
const APPROVE=new Set(["approve","승인"]), DENY=new Set(["decline","거절"]);

// Codex logs text that Agent Manager types into a chat as the user's own, so such a line must never be typed there.
export function isAnswerLine(text:string){
  const line=/^(\S+) #\d+ [a-f0-9]{16}$/.exec(text.trim());
  return !!line && (APPROVE.has(line[1]!) || DENY.has(line[1]!));
}

// Optional legacy binding identifier; this release sets only `since` via watchMain.
export interface MainChat {workstream:string;agent:string;threadId:string;since:number;binding?:string|null}

// The registry stores no time for a change of Main. This process is its only writer, so temporary triggers on
// that connection record when the current binding began. Nothing is stored: after a restart the watch starts
// again.
export function watchMain(db:DatabaseSync,workstream:string,verify:(ws:string,agent:string,thread:string)=>boolean):()=>MainChat|null{
  // Rounded up, so a challenge in the same millisecond as the change never counts.
  const now="CAST(unixepoch('now','subsec')*1000 AS INTEGER)+1";
  const watch=(name:string,event:string,when:string,ids:string)=>`CREATE TEMP TRIGGER IF NOT EXISTS main_since_${name}
    AFTER ${event} WHEN ${when} BEGIN UPDATE main_since SET at=${now} WHERE workstream IN (${ids}); END;`;
  const led="SELECT id FROM workstreams WHERE main_agent_id IN (OLD.id,NEW.id)";
  db.exec(`CREATE TEMP TABLE IF NOT EXISTS main_since(workstream TEXT PRIMARY KEY, at INTEGER NOT NULL);
    ${watch("main","UPDATE OF id,main_agent_id ON main.workstreams",
      "OLD.id IS NOT NEW.id OR OLD.main_agent_id IS NOT NEW.main_agent_id","OLD.id,NEW.id")}
    ${watch("new","INSERT ON main.workstreams","1","NEW.id")}
    ${watch("chat","UPDATE OF id,source,external_id,kind,ended_at,role,parent_id ON main.agents",
      `OLD.id IS NOT NEW.id OR OLD.source IS NOT NEW.source OR OLD.external_id IS NOT NEW.external_id OR OLD.kind IS NOT NEW.kind
       OR OLD.ended_at IS NOT NEW.ended_at OR OLD.role IS NOT NEW.role OR OLD.parent_id IS NOT NEW.parent_id`,led)}
    ${watch("rejoin","INSERT ON main.agents","1","SELECT id FROM workstreams WHERE main_agent_id=NEW.id")}`);
  db.prepare(`INSERT OR IGNORE INTO temp.main_since VALUES(?,${now})`).run(workstream);
  // The triggers do not see another connection. Any commit from one starts a new watch.
  const commits=()=>db.prepare("PRAGMA data_version").get()?.data_version;
  let seen=commits();
  return ()=>{
    const version=commits();
    if(version!==seen){
      db.prepare(`UPDATE temp.main_since SET at=${now} WHERE workstream=?`).run(workstream);
      seen=version;
    }
    const row=db.prepare(`SELECT a.id AS agent,a.source,a.external_id AS thread,s.at AS since
      FROM main.workstreams w JOIN main.agents a ON a.id=w.main_agent_id
      JOIN main.workstream_threads t ON t.agent_id=a.id AND t.workstream_id=w.id
      JOIN temp.main_since s ON s.workstream=w.id WHERE w.id=? AND a.ended_at IS NULL`).get(workstream) as
      {agent:string;source:string;thread:string|null;since:number}|undefined;
    if(!row?.thread || !verify(workstream,row.agent,row.thread))return null;
    return {workstream,agent:row.agent,threadId:row.source==="agy-app"?"agy:"+row.thread:row.thread,since:row.since};
  };
}
