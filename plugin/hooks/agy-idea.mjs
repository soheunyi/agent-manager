// No inbox text, prompt, transcript or unrelated tool input leaves this hook.
import {readFileSync} from "node:fs";
import {homedir} from "node:os";
import {join} from "node:path";
import {request} from "node:http";

export function receipt(h) {
  const command=h?.toolCall?.args?.CommandLine;
  if(h?.hookEventName!=="PostToolUse" || h.toolCall?.name!=="run_command" ||
    !h.conversationId || h.rootConversationId!==h.conversationId || h.error ||
    typeof command!=="string" || !command.startsWith("python3 -I -B ") ||
    !command.includes("/idea_request.py --agy "+h.conversationId+" '") ||
    typeof h.result!=="string" || !/^Command exited with code 0\.\n\nCommand output:\nAM-IDEA-PROOF [a-f0-9]{32} [a-f0-9]{64}$/.test(h.result.replace(/\r?\n$/,"")))return null;
  const {conversationId,rootConversationId,transcriptPath,result}=h;
  return {thread:"agy:"+conversationId,receipt:{conversationId,rootConversationId,transcriptPath,result:result.replace(/\r?\n$/,""),command,call:h.toolCall.id}};
}

async function main(){
  let input="";
  for await(const chunk of process.stdin)input+=chunk;
  const body=receipt(JSON.parse(input));
  if(!body)return;
  const token=readFileSync(join(homedir(),".config/agent-manager/token"),"utf8").trim();
  if(!token)return;
  await new Promise((resolve,reject)=>{
    const r=request({hostname:"127.0.0.1",port:process.env.AM_PORT||7777,path:"/api/act/idea-worker",method:"POST",
      signal:AbortSignal.timeout(4000),headers:{"Content-Type":"application/json",Authorization:"Bearer "+token}},
      res=>{res.resume();res.on("end",resolve);});
    r.on("error",reject);
    r.end(JSON.stringify(body));
  });
}
if(import.meta.main) {
  try {await main();}catch{/* An unavailable receipt must never authorize a request. */}
  console.log("{}");
}
