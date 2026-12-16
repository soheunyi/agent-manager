import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, expect, vi } from "vitest";
import { prepareAgySession, loadAgyReport } from "../server/dispatch/agySession.ts";
import { loadCodexReport } from "../server/codexWorkerAccounts/probe.ts";

it("recovers reports through both CLI transports, including empty ACP load acknowledgments",async()=>{
  const root=mkdtempSync(join(tmpdir(),"native-cli-"));
  const id="12345678-1234-1234-1234-123456789abc", attempt="att_"+"a".repeat(32);
  try {
    mkdirSync(join(root,"sessions"));
    writeFileSync(join(root,"sessions","thread.jsonl"),"");
    vi.stubEnv("PATH",root);
    for (const cli of ["agy","codex"]) writeFileSync(join(root,cli),"#!"+process.execPath+"\n"+`
      const agy=process.argv[2]==="acp", sid="${id}";
      const prompt="First line AM-RESULT ${attempt} followed by a space";
      const answer="AM-RESULT ${attempt} OK\\n42\\nAM-END";
      require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
        const {id,method,params}=JSON.parse(line);
        const reply=result=>console.log(JSON.stringify({jsonrpc:"2.0",id,result}));
        if (method==="initialize") return reply({protocolVersion:1});
        if (method==="initialized") return;
        if (agy && method==="session/new") return reply({sessionId:sid});
        if (agy && method==="session/load" && params.sessionId===sid) {
          const update=(sessionUpdate,text)=>console.log(JSON.stringify({jsonrpc:"2.0",method:"session/update",
            params:{sessionId:sid,update:{sessionUpdate,content:{type:"text",text}}}}));
          update("user_message_chunk",prompt);
          update("agent_message_chunk",answer);
          return reply(process.env.TEST_WRONG_ID?{sessionId:sid.replace("1","2")}:{});
        }
        if (!agy && method==="thread/read" && params.threadId===sid && params.includeTurns)
          return reply({thread:{id:sid,path:process.env.CODEX_HOME+"/sessions/thread.jsonl",
            turns:[{status:"completed",items:[{type:"userMessage",content:[{type:"text",text:prompt}]},
              {type:"agentMessage",text:answer,phase:"final_answer"}]}]}});
        process.exit(1);
      });
    `,{mode:0o700});
    const expected={status:"succeeded",result:"42"};
    expect(await prepareAgySession(root)).toBe(id);
    expect(await loadAgyReport(root,id,attempt)).toEqual(expected);
    expect(await loadCodexReport(root,root,id,attempt)).toEqual(expected);
    vi.stubEnv("TEST_WRONG_ID","1");
    expect(await loadAgyReport(root,id,attempt)).toBeNull();
  } finally { vi.unstubAllEnvs(); rmSync(root,{recursive:true,force:true}); }
});
