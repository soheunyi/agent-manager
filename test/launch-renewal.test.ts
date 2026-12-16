import { expect, it, vi } from "vitest";
import { trackAgyLaunch, withAgyLaunch } from "../server/dispatch/agySession.ts";
import type { HerdrAgent } from "../server/herdr.ts";

it("renews AGY before expiry only after verifying the same file and process", async ()=>{
  const kind="agy";
  const now=vi.spyOn(Date,"now").mockReturnValue(0);
  try {
    const pane="renew-"+kind;
    const row={pane_id:pane,agent:kind,name:"test"} as HerdrAgent;
    const proc={pid:123,name:"antigravity",argv:[kind,"--conversation","id"]};
    const inspect=async()=>({pane_id:pane,foreground_processes:[proc]});
    const owns=vi.fn(async()=>true);
    trackAgyLaunch(pane,"test","id");
    const read=()=>withAgyLaunch(row,inspect,owns);
    expect((await read()).agent_session?.value).toBe("id");
    now.mockReturnValue(49000);
    await read();
    expect(owns).toHaveBeenCalledTimes(2);
    now.mockReturnValue(61000);
    expect((await read()).agent_session?.value).toBe("id");
    now.mockReturnValue(113000);
    proc.pid++;
    expect(await read()).toBe(row);
    proc.pid--;
    owns.mockResolvedValue(false);
    expect(await read()).toBe(row);
  } finally { now.mockRestore(); }
});
