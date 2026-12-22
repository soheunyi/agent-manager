import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { Socket } from "node:net";

const host="local_11111111-1111-4111-8111-111111111111";
const other="local_22222222-2222-4222-8222-222222222222";
const session="33333333-3333-4333-8333-333333333333";
const claude=homedir()+"/Library/Application Support/Claude/claude-code-fixed/a/claude.app/Contents/MacOS/claude";
const start="Tue Dec 22 01:36:05 2026";

const os=vi.hoisted(()=>({args:"",hosts:"",start:"",mock:false,calls:[] as string[][]}));
vi.mock("node:child_process",async original=>{
  const real=await original<typeof import("node:child_process")>();
  return {...real,execFile:(file:string,args:string[],opts:object,done:(e:Error|null,data?:object)=>void)=>{
    if(!os.mock) return real.execFile(file,args,opts,(e,stdout,stderr)=>done(e,{stdout,stderr}));
    os.calls.push([file,...args]);
    if(file==="/bin/sh") return os.hosts ? done(null,{stdout:os.hosts}) : done(Error("no match"));
    const root="/Applications/Claude.app/Contents/";
    const chain=["","","",root+"MacOS/Claude",root+"Helpers/disclaimer",claude,"/bin/zsh","/usr/bin/python3"];
    const id=Number(args[args.indexOf("-p")+1]);
    done(null,{stdout:file.endsWith("/lsof")?"p7\nn127.0.0.1:49000->127.0.0.1:7777\n":
      args.at(-1)==="args="?os.args:args.at(-1)==="lstart="?os.start+"    \n":`  ${id-1} ${chain[id]}\n`});
  }};
});
vi.mock("../server/claudeIdea.ts",async original=>({
  ...await original<typeof import("../server/claudeIdea.ts")>(),
  claudeSession:()=>({id:session}),
}));
const { argsFromEnv, claudePeer, launchedFor }=await import("../server/claudePeer.ts");
const { desktopProcess }=await import("../server/claudeIdea.ts");

let dir="";
let config:string|undefined;
beforeAll(()=>{
  dir=realpathSync(mkdtempSync(join(tmpdir(),"am-launch-")));
  mkdirSync(join(dir,"sessions"));
  writeFileSync(join(dir,"sessions","5.json"),JSON.stringify({pid:5,hostSessionId:host,sessionId:session,
    entrypoint:"claude-desktop",kind:"interactive",procStart:start}));
  config=process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR=dir;
});
afterAll(()=>{
  if(config===undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR=config;
  rmSync(dir,{recursive:true,force:true});
});

it("recognizes only the exact environment launch",()=>{
  expect(argsFromEnv(claude+" --args-from-env\n",claude)).toBe(true);
  for(const args of [claude,claude+" --resume=x --args-from-env",claude+" --args-from-env --resume=x",
    claude+" --args-from-env-file","/bin/zsh --args-from-env","/other"+claude+" --args-from-env",
    claude+" --resume=old /fake/claude --args-from-env",claude+" --resume=old --model x/claude --args-from-env"])
    expect(argsFromEnv(args,claude)).toBe(false);
});

describe.runIf(process.platform==="darwin")("host ID in the launch environment",()=>{
  // Stands in for ps, so the real shell filter runs without reading any process.
  const fake=(output:string,exit=0)=>{
    const file=join(dir,"ps");
    writeFileSync(file,Buffer.from(`#!/bin/sh\ncat <<'END'\n${output}\nEND\nexit ${exit}\n`,"latin1"));
    chmodSync(file,0o700);
    return file;
  };
  const id=(value:string)=>"CLAUDE_CODE_HOST_SESSION_ID="+value;
  it("accepts one exact entry among other values",async()=>{
    expect(await launchedFor(5,host,fake(`claude --args-from-env TOKEN=fake ${id(host)} HOME=/x`))).toBe(true);
  });
  it.each([
    ["missing","claude --args-from-env HOME=/x"],
    ["another chat",id(other)],
    ["a longer ID",id(host)+"0"],
    ["a renamed variable","X"+id(host)],
    ["two chats",`${id(host)} ${id(other)}`],
    ["a repeated entry",`${id(host)} NOTE=a ${id(host)}`],
  ])("refuses %s",async(_,output)=>{
    expect(await launchedFor(5,host,fake(output))).toBe(false);
  });
  it("ignores the server's own locale and grep options",async()=>{
    vi.stubEnv("LC_ALL","en_US.UTF-8");
    vi.stubEnv("GREP_OPTIONS","-v");
    try {
      expect(await launchedFor(5,host,fake(`claude --args-from-env NOTE=\xff\xa0 ${id(host)} HOME=/x`))).toBe(true);
      expect(await launchedFor(5,host,fake("claude --args-from-env HOME=/x"))).toBe(false);
    } finally {vi.unstubAllEnvs();}
  });
  it("refuses when ps fails, even after printing a match",async()=>{
    expect(await launchedFor(5,host,fake(id(host),1))).toBe(false);
    expect(await launchedFor(5,host,join(dir,"absent"))).toBe(false);
  });
});

it("ties the session record to the process start time only when asked",()=>{
  expect(desktopProcess(5,host,session)).toBe(true);
  expect(desktopProcess(5,host,session,start)).toBe(true);
  expect(desktopProcess(5,host,session,"Tue Dec 22 01:36:06 2026")).toBe(false);
  expect(desktopProcess(5,host,session,"")).toBe(false);
});

describe.runIf(process.platform==="darwin")("a Desktop caller launched from the environment",()=>{
  const socket={remotePort:49000,localPort:7777,remoteAddress:"127.0.0.1",localAddress:"127.0.0.1"} as Socket;
  const peer=async(changes:Partial<typeof os>={})=>{
    Object.assign(os,{mock:true,calls:[],args:claude+" --args-from-env\n",
      hosts:" CLAUDE_CODE_HOST_SESSION_ID="+host+"\n",start},changes);
    try {return await claudePeer(socket,host);} finally {os.mock=false;}
  };
  it("verifies the matching chat and process",async()=>{
    expect(await peer()).toBe(true);
    // Only the filtered shell command may ask ps for an environment.
    expect(os.calls.filter(c=>c[0]!=="/bin/sh" && c.includes("-E"))).toEqual([]);
  });
  it("refuses another chat, no host ID or a reused process ID",async()=>{
    expect(await peer({hosts:" CLAUDE_CODE_HOST_SESSION_ID="+other+"\n"})).toBe(false);
    expect(await peer({hosts:""})).toBe(false);
    expect(await peer({start:"Tue Dec 22 02:00:00 2026"})).toBe(false);
  });
  it("never uses the environment to excuse a wrong command-line session",async()=>{
    expect(await peer({args:claude+" --resume=old\n"})).toBe(false);
    expect(os.calls.some(c=>c[0]==="/bin/sh")).toBe(false);
    expect(await peer({args:claude+" --resume="+session+"\n"})).toBe(true);
  });
});
