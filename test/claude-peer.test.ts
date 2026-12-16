import { expect,it } from "vitest";
import { homedir } from "node:os";
import { clientPid, desktopAncestor, matchesSessionArg } from "../server/claudePeer.ts";

it("requires the unique client endpoint rather than the listener or a reused port",()=>{
  const client="n127.0.0.1:49999->127.0.0.1:7777";
  const server="p17\nf6\nn127.0.0.1:7777->127.0.0.1:49999";
  const data=server+"\np25\nf9\n"+client+"\n";
  expect(clientPid(data,49999,7777)).toBe(25);
  expect(clientPid(data,49999,7778)).toBeUndefined();
  expect(clientPid(server,49999,7777)).toBeUndefined();
  expect(clientPid(data+"p55\n"+client,49999,7777)).toBeUndefined();
});

it("refuses shell and worker callers even with the same session metadata",async()=>{
  const root="/Applications/Claude.app/Contents/";
  const binary=homedir()+"/Library/Application Support/Claude/claude-code-fixed/a/claude.app/Contents/MacOS/claude";
  const chain=["","","",""+root+"MacOS/Claude",root+"Helpers/disclaimer",binary,"/bin/zsh","/usr/bin/python3"];
  const info=async(pid:number)=>({parent:pid-1,path:chain[pid]??""});
  const verify=(sid:string)=>desktopAncestor(7,"host",sid,info,(pid,host,session)=>pid===5&&host==="host"&&session==="bound");
  expect(await verify("bound")).toBe(true);
  expect(await verify("wrong")).toBe(false);
  chain[4]="/bin/zsh";
  expect(await verify("bound")).toBe(false);
  chain[4]=root+"Helpers/disclaimer";
  chain[3]="/usr/bin/herdr";
  expect(await verify("bound")).toBe(false);
  chain[3]=root+"MacOS/Claude";
  chain[5]="/usr/bin/claude";
  expect(await verify("bound")).toBe(false);
});

it("requires one matching OS session argument and refuses session rotation",()=>{
  expect(matchesSessionArg("claude --resume=old --model x","old")).toBe(true);
  expect(matchesSessionArg("claude --session-id new","new")).toBe(true);
  for(const args of ["claude --resume=old","claude --model new","claude --resume=newer","claude --resume=old --session-id=new"])
    expect(matchesSessionArg(args,"new")).toBe(false);
});

import { vi } from "vitest";
import { claudePeer } from "../server/claudePeer.ts";
import type { Socket } from "node:net";

const osRows=vi.hoisted(()=>({args:"--resume bound"}));
vi.mock("node:child_process",()=>({
  execFile:(file:string,args:string[],opts:object,done:(e:null,data:object)=>void)=>{
    const chain=["","","","/Applications/Claude.app/Contents/MacOS/Claude",
      "/Applications/Claude.app/Contents/Helpers/disclaimer",
      homedir()+"/Library/Application Support/Claude/claude-code-fixed/v/claude.app/Contents/MacOS/claude",
      "/bin/zsh","/usr/bin/python3"];
    const id=Number(args[2]);
    const stdout=file.endsWith("/lsof")?"p7\nn127.0.0.1:49000->127.0.0.1:7777\n":
      args.at(-1)==="args="?osRows.args:"  "+(id-1)+" "+chain[id]+"\n";
    done(null,{stdout});
  }
}));
vi.mock("../server/claudeIdea.ts",()=>({
  claudeSession:()=>({id:"bound"}),
  desktopProcess:(pid:number,host:string,id:string)=>pid===5 && host==="local_host" && id==="bound",
}));
it.runIf(process.platform==="darwin")("checks the live socket, ps ancestry and session args as one peer",async()=>{
  const socket={remotePort:49000,localPort:7777,remoteAddress:"127.0.0.1",localAddress:"127.0.0.1"} as Socket;
  expect(await claudePeer(socket,"local_host")).toBe(true);
  osRows.args="--resume changed";
  expect(await claudePeer(socket,"local_host")).toBe(false);
});
