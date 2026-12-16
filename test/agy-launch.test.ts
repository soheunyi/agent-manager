import { expect, it, vi } from "vitest";
import { trackAgyLaunch, withAgyLaunch } from "../server/dispatch/agySession.ts";
import type { HerdrAgent } from "../server/herdr.ts";

it("requires the prepared conversation, an open DB and a stable PID until native evidence takes over",async()=>{
  const row={pane_id:"p",agent:"agy",name:"test"} as HerdrAgent;
  const proc={pid:10,name:"antigravity",argv:["agy","--conversation","other"]};
  const inspect=async()=>({pane_id:"p",foreground_processes:[proc]});
  const opened=vi.fn(async()=>false);
  const check=()=>withAgyLaunch(row,inspect,opened);
  trackAgyLaunch("p","test","prepared");
  expect(await check()).toBe(row);
  expect(opened).not.toHaveBeenCalled();
  proc.argv[2]="prepared";
  expect(await check()).toBe(row);
  opened.mockResolvedValueOnce(true);
  expect((await check()).agent_session?.value).toBe("prepared");
  expect((await check()).agent_session?.value).toBe("prepared");
  proc.pid++;
  expect(await check()).toBe(row);
  const live={...row,agent_session:{value:"new"}};
  expect(await withAgyLaunch(live,inspect,opened)).toBe(live);
  proc.pid--;
  expect(await check()).toBe(row);
});
