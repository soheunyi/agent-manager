import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { parseFramedReport, type ResultProfile } from "./resultProfile.ts";

const duration = /^[✻✽✶✳✢]\s+\p{L}+ for \d+[smhd](?: \d+[smhd])*(?: · done \d{1,2}:\d{2}(?: [AP]M)?)?$/u;
const usage = /^(?:5h|7d) \d{1,3}%(?: · (?:5h|7d) \d{1,3}%)?$/;
const mode = /^[⏵⏸▶]{1,2} (?:auto mode on|bypass permissions on|accept edits on|plan mode on)(?: \(shift\+tab to cycle\))?(?: · ← \d+ agents?)?$/;
const divider = /^─{8,}$/;

// Each optional footer element may appear once, in screen order.
function ordered(lines: readonly string[], grammar: RegExp[]) {
  const content = lines.filter(Boolean).map(line => line.trimStart());
  let index = 0;
  for (const element of grammar) if (element.test(content[index] ?? "")) index++;
  return index === content.length;
}

const profile: ResultProfile = {
  provider: "claude",
  header: line => line.startsWith("⏺ ") ? line.slice(2) : null,
  composer: line => line.trimStart() === "❯",
  above: lines => ordered(lines, [duration, usage, divider]),
  below: lines => ordered(lines, [divider, usage, mode, /^\? for shortcuts$/]),
};

export const readClaudeReport = (provider: string, id: string, tail: string) =>
  parseFramedReport(profile, provider, id, tail);

// A narrow pane can wrap the attempt ID or lose the header entirely.
// Read only the bound CLI session, never a sibling or a Desktop transcript.
export async function loadClaudeReport(cwd:string, session:string, id:string) {
  if (!isAbsolute(cwd) || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(session) ||
      !/^att_[a-f0-9]{32}$/.test(id)) return null;
  const path=join(await realpath(homedir()),".claude","projects",cwd.replace(/[^a-zA-Z0-9]/g,"-"),session+".jsonl");
  if (await realpath(path)!==path) return null;
  const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const stat=await file.stat();
    if (!stat.isFile() || stat.nlink!==1 || stat.uid!==process.getuid?.()) return null;
    const size=Math.min(stat.size,2*1024*1024);
    const buffer=Buffer.alloc(size);
    if ((await file.read(buffer,0,size,stat.size-size)).bytesRead!==size) return null;
    const after=await file.stat();
    if (after.size!==stat.size || after.mtimeMs!==stat.mtimeMs) return null;
    const text=buffer.toString();
    if (!text.endsWith("\n")) return null;
    const lines=text.split("\n");
    if (size<stat.size) lines.shift();
    let requested=false;
    let answer:string|null=null;
    for (const line of lines) {
      if (!line) continue;
      const event=JSON.parse(line);
      if (event.type!=="user" && event.type!=="assistant") continue;
      if (event.sessionId!==session || event.entrypoint!=="cli" ||
          event.isSidechain!==false || event.userType!=="external" || event.message?.role!==event.type) return null;
      const content=event.message.content;
      // Only a verified subdirectory may differ within the task.
      if (event.cwd!==cwd) {
        const child=typeof event.cwd==="string" && event.cwd.startsWith(cwd+"/")
          ? await realpath(event.cwd).catch(()=>null) : null;
        const root=child && await realpath(cwd);
        if (!child || !root || !child.startsWith(root+"/")) { requested=false; answer=null; continue; }
      }
      // Plain task notifications have no trusted authorship field. A text
      // prefix cannot distinguish them from user input, so invalidate the request.
      if (event.type==="user" && event.isMeta!==true && typeof content==="string" &&
          content.trimStart().startsWith("<task-notification>")) { requested=false; answer=null; continue; }
      // Skill text, hook feedback and tool results do not start a new request.
      if (event.type==="user" && (event.isMeta===true ||
          (Array.isArray(content) && content.length && content.every(block=>block.type==="tool_result")))) continue;
      answer=null;
      if (event.type==="user") {
        requested=typeof content==="string" && content.includes("First line AM-RESULT "+id+" followed by");
      } else if (requested && event.message.stop_reason==="end_turn" && Array.isArray(content) &&
          content.length===1 && content[0].type==="text" && typeof content[0].text==="string") {
        answer=content[0].text;
      }
    }
    if (!answer) return null;
    const frame=answer.trim().split(/\r?\n/);
    const first=frame.shift();
    if (frame.pop()!=="AM-END") return null;
    const result=frame.join("\n").trim();
    if (!result || /AM-RESULT|AM-END/.test(result) || Buffer.byteLength(result)>32000) return null;
    if (first==="AM-RESULT "+id+" OK") return {status:"succeeded",result} as const;
    if (first==="AM-RESULT "+id+" FAILED") return {status:"failed",result} as const;
    return null;
  } finally { await file.close(); }
}
