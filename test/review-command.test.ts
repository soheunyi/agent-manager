import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ReviewRuntime } from "../server/reviewRuntime.ts";

const dir = resolve("plugin/skills/agent-manager");
const binding = { instance: "test", workstream: "ws", generation: 1 };
const ws = { id: "ws", name: "Agent Manager" };
const sha = "a".repeat(40);
const pull = { number: 1, user: { login: "soheunyi" }, state: "open", draft: false,
  base: { sha: "b".repeat(40) }, head: { sha } };
let home: string;

function python(source: string) {
  return execFileSync("python3", ["-I", "-B", "-c", [
    "import sys, pathlib", "sys.path.insert(0, sys.argv[1])", "import pr_review as r",
    "assert r.ROOT == pathlib.Path(sys.argv[2]) / '.config/agent-manager'", source,
  ].join("\n"), dir, home], { encoding: "utf8" }).trim();
}
function pulls(items: object[]) {
  writeFileSync(join(home, "pulls"), JSON.stringify(items));
}
function calls() {
  return readFileSync(join(home, "calls"), "utf8").trim().split("\n");
}
function fixture() {
  const host = {
    current: vi.fn(() => true),
    health: vi.fn(async () => ({ workstream: ws, workers: [], prReviewWake: true })),
    list: vi.fn(async () => ({ workstream: ws, agents: [
      { idea: "source", id: "owner", place: "idea", reach: { via: "codex" } },
      { idea: "source", id: "worker", place: "worker", reach: { via: "herdr" } },
    ] })),
    dispatch: vi.fn(async (_f: Record<string, unknown>): Promise<object> => ({ decision: "new-slot", agent: "reviewer" })),
    deliver: vi.fn(async (_f: Record<string, unknown>) => ({ status: "delivered" })),
  };
  return { host, runtime: new ReviewRuntime(binding, host) };
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "review-pass-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("PATH", home + ":" + process.env.PATH);
  writeFileSync(join(home, "calls"), "");
  pulls([pull]);
  writeFileSync(join(home, "gh"), `#!/usr/bin/env python3
import sys, json
from pathlib import Path
home = Path.home()
args = sys.argv[1:]
with (home/"calls").open("a") as f:
    print(" ".join(args), file=f)
if args[-1]=="user":
    result={"login":"soheunyi"}
elif "/pulls?" in args[-1]:
    result=[json.loads((home/"pulls").read_text())]
elif args[-1].endswith("/pulls/1"):
    result=next(p for p in json.loads((home/"pulls").read_text()) if p["number"]==1)
elif "/comments?" in args[-1]:
    result=[[]] if (home/"clean").exists() else [[dict(user={"login":"soheunyi"},html_url="fixture",body="Actionable findings\\n[P2] original\\n<!-- am-review sha="+"a"*40+" -->")]]
elif "--method" in args and "POST" in args:
    result=dict(user={"login":"soheunyi"},html_url="fixture",**json.load(sys.stdin))
elif any("/compare/" in a for a in args):
    result=[dict(filename="server/main.ts",status="modified",additions=1,deletions=1,patch="-a\\n+b")] if (home/"code").exists() else []
else:
    raise ValueError(args)
print(json.dumps(result))
`, { mode: 0o700 });
  python("with r.ledger() as db: r.record(db,1,'codex','source','worker')\nr._transfer_review_writer('test','ws',0,'server')");
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

const command={op:"merge-request",pr:1,head:sha,idea:"source",agent:"owner",generation:2};
it("limits requests to current owners, origin, head, and eligible stage",async()=>{
  const {host,runtime}=fixture();
  const send=(input:object)=>runtime.command(input,()=>true,host);
  expect(await send(command)).toEqual({state:"request-only"});
  for(const patch of [{idea:"other"},{head:"b".repeat(40)},{op:"deployment-request"},{op:"waive"}])
    await expect(send({...command,...patch})).rejects.toThrow();
  await expect(runtime.command(command,()=>false,host)).rejects.toThrow();
  expect(host.dispatch).not.toHaveBeenCalled();
  expect(calls().every(c=>!c.includes("POST"))).toBe(true);
});

it("uses one reserved second reviewer and retains the prior public verdict",async()=>{
  const {host,runtime}=fixture();
  python('with r.ledger() as db:\n'+
    ' h="a"*40; b="b"*40; report="Actionable findings\\n[P2] original"\n'+
    ' db.execute("insert into heads(pr,sha,base,author,idea,state) values(1,?,?,\\x27codex\\x27,\\x27source\\x27,\\x27done\\x27)",(h,b))\n'+
    ' db.execute("insert into reviewers values(1,?)",("first",))\n'+
    ' db.execute("insert into reviews(pr,sha,url,report,result) values(1,?,?,?,?)",(h,"fixture",report,"actionable"))\n'+
    ' db.execute("insert into review_checks values(1,?,?,?,?)",(h,b,"full",r.comment_digest(report+"\\n"+r.marker(h))))');
  const dispute=()=>runtime.command({...command,op:"dispute"},()=>true,host);
  expect(await dispute()).toMatchObject({state:"reserved"});
  expect(await dispute()).toMatchObject({state:"reserved"});
  expect(host.dispatch).toHaveBeenCalledOnce();
  expect(host.dispatch.mock.calls[0]![0].excluded).toEqual(["first","owner","worker"]);
  expect(calls().every(c=>!c.includes("POST"))).toBe(true);
});

it("pins the owning Idea's review effort across commits without reusing a ticket",async()=>{
  const {host,runtime}=fixture();
  writeFileSync(join(home,"clean"),"");
  const plan={...command,op:"review-plan",key:"choice",depth:"full",tier:"heavy"};
  const send=(input:object)=>runtime.command(input,()=>true,host);
  await expect(send(plan)).rejects.toThrow();
  pulls([{...pull,draft:true}]);
  for(const patch of [{idea:"other"},{head:"c".repeat(40)},{tier:"unknown"},{depth:"none"}])
    await expect(send({...plan,...patch})).rejects.toThrow();
  for(let i=0;i<2;i++) expect(await send(plan)).toEqual({state:"planned",depth:"full",tier:"heavy"});
  await expect(send({...plan,depth:"light"})).rejects.toThrow();
  for(const head of [sha,"c".repeat(40)]){
    pulls([{...pull,head:{sha:head}}]);
    await runtime.reconcile();
    const job=host.dispatch.mock.calls.at(-1)?.[0];
    expect(job).toMatchObject({tier:"heavy",reviewImplementer:"worker"});
    expect(job?.brief).toContain("head "+head);
    expect(job?.brief).toContain("Review depth full");
  }
  expect(host.dispatch).toHaveBeenCalledTimes(2);
  expect(host.dispatch.mock.calls[0]![0].label).not.toEqual(host.dispatch.mock.calls[1]![0].label);
});

it.each([true,false])("checks light code review and rejects a late plan after reservation (planned %s)",async planned=>{
  const {host,runtime}=fixture();
  writeFileSync(join(home,"clean"),"");
  writeFileSync(join(home,"code"),"");
  const plan={...command,op:"review-plan",key:"light",depth:"light",tier:"light"};
  const send=()=>runtime.command(plan,()=>true,host);
  if(planned){
    pulls([{...pull,draft:true}]);
    expect(await send()).toMatchObject({state:"planned"});
  }
  pulls([pull]);
  await runtime.reconcile();
  const job=host.dispatch.mock.calls[0]![0];
  if(planned){
    expect(job.tier).toBe("light");
    expect(job.brief).toContain("Review depth light. Check changed behavior");
  }
  pulls([{...pull,draft:true}]);
  if(!planned){
    expect(job.brief).toContain("Review depth full");
    await expect(send()).rejects.toThrow();
    python("with r.ledger() as db: db.execute(\"update heads set state='ready',body='No findings'\")");
    pulls([pull]);
    await runtime.reconcile("worker");
    expect(python("with r.ledger() as db: print(db.execute('select count(*) from reviews').fetchone()[0])")).toBe("1");
    pulls([{...pull,draft:true}]);
    await expect(send()).rejects.toThrow();
  }
  expect(host.dispatch).toHaveBeenCalledOnce();
});
