import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, expect, vi } from "vitest";
import { prepareWorkerThread } from "../server/codexWorkerAccounts/probe.ts";

it.each(["empty","used","signed-out"])("prepares only a signed-in empty Codex thread (%s)",async mode=>{
  const dir=mkdtempSync(join(tmpdir(),"fake-codex-"));
  try {
    vi.stubEnv("PATH",dir);
    writeFileSync(join(dir,"codex"),"#!"+process.execPath+"\n"+`
      const fs=require("node:fs");
      if(fs.realpathSync(process.env.CODEX_HOME)!==fs.realpathSync(process.cwd())) process.exit(1);
      require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
        const {id,method,params}=JSON.parse(line);
        fs.appendFileSync("calls",method+"\\n");
        const reply=result=>console.log(JSON.stringify({id,result}));
        switch(method) {
          case "initialize": return reply({});
          case "initialized": return;
          case "account/read": return reply({account:${mode==="signed-out"?"null":'{type:"chatgpt"}'}});
          case "thread/start":
            if(params.ephemeral || params.threadSource!=="agent_manager_worker") process.exit(2);
            return reply({thread:{id:"12345678-1234-1234-1234-123456789abc",turns:${mode==="used"?"[{}]":"[]"}}});
          case "thread/name/set": return reply({});
          default: process.exit(3);
        }
      });
    `,{mode:0o700});
    const result=prepareWorkerThread(dir,dir,null);
    if(mode==="empty") await expect(result).resolves.toMatchObject({id:"12345678-1234-1234-1234-123456789abc"});
    else await expect(result).rejects.toThrow();
    const calls=readFileSync(join(dir,"calls"),"utf8").trim().split("\n");
    expect(calls).toEqual(["initialize","initialized","account/read",
      ...(mode==="signed-out"?[]:["thread/start"]),...(mode==="empty"?["thread/name/set"]:[])]);
  } finally {
    vi.unstubAllEnvs();
    rmSync(dir,{recursive:true,force:true});
  }
});
