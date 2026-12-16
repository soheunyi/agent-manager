import { localCodexSession } from "../server/codexThreads.ts";
import { expect, it, vi } from "vitest";
import { trackCodexLaunch, withCodexLaunch } from "../server/dispatch/codexLaunch.ts";
import { trackAgyLaunch, withAgyLaunch } from "../server/dispatch/agySession.ts";
import { herdrAgentToView } from "../server/snapshot.ts";
import type { HerdrAgent } from "../server/herdr.ts";

it.each(["codex","agy"])("renews %s before expiry only after verifying the same file and process", async kind=>{
  const now=vi.spyOn(Date,"now").mockReturnValue(0);
  try {
    const pane="renew-"+kind;
    const row={pane_id:pane,agent:kind,name:"test"} as HerdrAgent;
    const codex=kind==="codex";
    const proc={pid:123,name:codex?"codex":"antigravity",argv:[kind,codex?"resume":"--conversation","id"]};
    const inspect=async()=>({pane_id:pane,foreground_processes:[proc]});
    const owns=vi.fn(async()=>true);
    if(codex) trackCodexLaunch(pane,"test",{key:"second",home:"home",session:"id"});
    else trackAgyLaunch(pane,"test","id");
    const read=()=>codex?withCodexLaunch(row,inspect,owns):withAgyLaunch(row,inspect,owns);
    expect((await read()).agent_session?.value).toBe("id");
    now.mockReturnValue(49000);
    const snapshot=await read();
    expect(owns).toHaveBeenCalledTimes(2);
    now.mockReturnValue(61000);
    if(codex) expect(localCodexSession(herdrAgentToView(snapshot))).toBe("id");
    expect((await read()).agent_session?.value).toBe("id");
    now.mockReturnValue(113000);
    proc.pid++;
    expect(await read()).toBe(row);
    proc.pid--;
    owns.mockResolvedValue(false);
    expect(await read()).toBe(row);
  } finally { now.mockRestore(); }
});
