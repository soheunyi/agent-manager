import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { MainPicker } from "../web/src/MainPicker.tsx";
import { patchWorkstream, addWorkstreamThread } from "../web/src/api.ts";
import { view } from "./helpers.ts";
import type { WorkstreamView } from "../shared/types.ts";

vi.mock("../web/src/api.ts", () => ({
  patchWorkstream: vi.fn(async () => ({})), addWorkstreamThread: vi.fn(async () => ({})),
}));

const desktop = (id: string) => view({id, key:"claude-app:"+id, app:{id,model:null}});
const member = desktop("member");
const agents = [member,desktop("new"),desktop("other"),desktop("old")];
const ws: WorkstreamView = {id:"local", name:"Project", mainId:null, threadIds:["member","old"],
  workerRouting:{mode:"server",state:"active",eligibleIdeas:[]}};
const workstreams = [ws,{id:"elsewhere",name:"Other",threadIds:["other"],mainId:"other"}];

it("Attach Main offers an existing member and promotes directly in server mode", () => {
  const actions = {setMain:vi.fn(), addThread:vi.fn()};
  const picker = MainPicker({ws,agents,workstreams,actions});
  const html = renderToStaticMarkup(picker);
  expect(html).toContain("Attach Main chat to Project");
  expect(html).toContain('value="member"');
  expect(html).not.toContain('value="other"');
  picker.props.onChange({target:{value:"member"}});
  expect(actions.setMain).toHaveBeenCalledExactlyOnceWith(ws.id, member);
  expect(actions.addThread).not.toHaveBeenCalled();
});

it("Change Main sends just one PATCH for a new Desktop thread", () => {
  const run=vi.fn();
  const picker=MainPicker({ws:{...ws,mainId:"old"},agents,workstreams,run});
  const html=renderToStaticMarkup(picker);
  expect(html).toContain("Change Main");
  expect(html).toContain('value="new"');
  expect(html).not.toContain('value="other"');
  picker.props.onChange({target:{value:"new"}});
  expect(patchWorkstream).toHaveBeenCalledExactlyOnceWith(ws.id,{mainAgentId:"new"});
  expect(addWorkstreamThread).not.toHaveBeenCalled();
  expect(run).toHaveBeenCalledOnce();
});
