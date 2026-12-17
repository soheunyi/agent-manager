// Local numeric observations only. These files never enter transcript search or wake logic.
import { constants } from "node:fs";
import { open, realpath, type FileHandle } from "node:fs/promises";
import { basename, join, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type Feed = "agy-app" | "agy-cli" | "second";
type Row = Record<string,unknown>;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const maxBytes = 2 * 1024 * 1024;

async function rollout(home:string, id:string) {
  const root = join(home,".codex-second");
  const file = join(root,"state_5.sqlite");
  if (await realpath(file)!==file) return;
  const db = new DatabaseSync(file,{readOnly:true});
  try {
    db.exec("PRAGMA trusted_schema=OFF");
    const path = db.prepare("SELECT rollout_path FROM threads WHERE id=?").get(id)?.rollout_path;
    if (typeof path==="string" && resolve(path)===path && path.startsWith(join(root,"sessions")+sep) &&
        basename(path).endsWith("-"+id+".jsonl")) return path;
  } finally { db.close(); }
}

async function read(fd:FileHandle, start:number, size:number) {
  const data=Buffer.alloc(size);
  const result=await fd.read(data,0,size,start);
  if (result.bytesRead!==size) throw Error("Incomplete usage read");
  return data.toString("utf8");
}

function parse(line:string): Row | undefined {
  try {
    const value=JSON.parse(line);
    if (value && typeof value==="object" && !Array.isArray(value)) return value;
  } catch { /* skip malformed records */ }
}

// Re-read the tail on changes because AGY rewrites steps in place. Cache
// file versions only, and let the usage ledger deduplicate overlapping tails.
export class UsageFiles {
  private home:string;
  private versions = new Map<string,{version:string; file:string; size:number}>();
  constructor(home:string) { this.home=home; }

  retain(keys:Set<string>) {
    for (const key of this.versions.keys()) if (!keys.has(key)) this.versions.delete(key);
  }

  async rows(feed:Feed, id:string, since:number):Promise<Row[]> {
    if (!uuid.test(id)) return [];
    try {
      const file = feed==="second" ? await rollout(this.home,id) :
        join(this.home,".gemini",feed==="agy-cli"?"antigravity-cli":"antigravity",
          "brain",id,".system_generated","logs","transcript.jsonl");
      if (!file || await realpath(file)!==file) return [];
      const fd = await open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
      try {
        const stat=await fd.stat();
        if (!stat.isFile() || stat.uid!==process.getuid?.() || stat.nlink!==1 || !stat.size || stat.mtimeMs<since) return [];
        const key=feed+":"+id;
        const identity=[stat.dev,stat.ino,since].join(":");
        const version=[identity,stat.size,stat.mtimeMs,stat.ctimeMs].join(":");
        const prior=this.versions.get(key);
        if (prior?.version===version) return [];
        // Codex appends JSONL. Include overlap for an unfinished token line.
        // AGY can replace an earlier step, so rescan its bounded tail.
        const offset=feed==="second" && prior?.file===identity && prior.size<stat.size
          ? prior.size-64*1024 : 0;
        const start=Math.max(0,stat.size-maxBytes,offset);
        const data=await read(fd,start,stat.size-start);
        if (feed==="second") {
          const header=start ? await read(fd,0,Math.min(stat.size,256*1024)) : data;
          const meta=parse(header.split("\n",1)[0]!);
          if (meta?.type!=="session_meta" || (meta.payload as Row|null)?.id!==id) return [];
        }
        const after=await fd.stat();
        if (after.size!==stat.size || after.ctimeMs!==stat.ctimeMs) return [];
        const lines=data.split("\n");
        if (start) lines.shift();
        lines.pop(); // incomplete trailing record or the empty line after the last newline
        const rows:Row[]=[];
        for (const line of lines) {
          if (!line.includes(feed==="second"?'"token_count"':'"input_tokens"')) continue;
          const row=parse(line);
          if (!row) continue;
          const stamp=feed==="second" ? row.timestamp : row.created_at;
          if (typeof stamp!=="string" || !(Date.parse(stamp)>=since)) continue;
          if (feed==="second") {
            const event=row.payload as Row|undefined;
            if (row.type==="event_msg" && event?.type==="token_count")
              rows.push({timestamp:stamp,type:row.type,payload:{type:event.type,info:event.info}});
          } else {
            const {type,source,status,step_index,input_tokens,cache_read_tokens,output_tokens}=row;
            rows.push({created_at:stamp,type,source,status,step_index,input_tokens,cache_read_tokens,output_tokens});
          }
        }
        this.versions.set(key,{version,file:identity,size:stat.size});
        return rows;
      } finally { await fd.close(); }
    } catch { return []; } // An absent, locked or rotating source is a gap.
  }
}
