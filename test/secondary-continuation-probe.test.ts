import { it, expect, vi } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resumeSecondary } from "../server/codexWorkerAccounts/fresh.ts";

it.each(["ok","signed-out","floor","missing","mismatch","foreign","invalid"])(
  "reads only the recorded secondary session through a synthetic server (%s)", async mode => {
    const root=realpathSync(mkdtempSync(join(tmpdir(),"continuation-")));
    const home=join(root,".codex-second");
    const session=mode==="invalid"?"--last":"12345678-1234-1234-1234-123456789abc";
    try {
      mkdirSync(join(root,".codex"));
      mkdirSync(join(home,"sessions"),{recursive:true});
      writeFileSync(join(home,"sessions","thread"),"");
      vi.stubEnv("HOME",root);
      vi.stubEnv("PATH",root);
      vi.stubEnv("FIXTURE_MODE",mode);
      writeFileSync(join(root,"codex"),"#!"+process.execPath+"\n"+String.raw`
        const fs=require("node:fs");
        const mode=process.env.FIXTURE_MODE;
        if(process.env.CODEX_HOME!==process.cwd()+"/.codex-second")process.exit(1);
        require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
          const {method,id,params}=JSON.parse(line);
          fs.appendFileSync("calls",method+"\n");
          const reply=result=>console.log(JSON.stringify({id,result}));
          switch(method){
            case "initialize": return reply({});
            case "initialized": return;
            case "account/read": return reply({account:mode==="signed-out"?null:{type:"chatgpt"}});
            case "account/rateLimits/read": return reply({ordinaryUsageAllowed:true,
              rateLimits:{primary:{usedPercent:mode==="floor"?96:10}}});
            case "thread/read":
              if(params.threadId!=="12345678-1234-1234-1234-123456789abc" || params.includeTurns!==false)process.exit(2);
              if(mode==="missing")return reply({});
              return reply({thread:{id:mode==="mismatch"?"other":params.threadId,
                path:mode==="foreign"?process.cwd()+"/calls":process.env.CODEX_HOME+"/sessions/thread"}});
            default:process.exit(3);
          }
        });
      `,{mode:0o700});
      const run=resumeSecondary(session,root);
      if(mode==="ok")await expect(run).resolves.toEqual({key:"second",home,session});
      else await expect(run).rejects.toThrow();
      if(mode!=="invalid")expect(readFileSync(join(root,"calls"),"utf8").trim().split("\n")).toEqual([
        "initialize","initialized","account/read",...(mode==="signed-out"?[]:["account/rateLimits/read"]),
        ...(["signed-out","floor"].includes(mode)?[]:["thread/read"]),
      ]);
    } finally {
      vi.unstubAllEnvs();
      rmSync(root,{recursive:true,force:true});
    }
  });
