import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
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

afterEach(() => vi.clearAllMocks());

it("Set Main offers an existing member and promotes directly in server mode", () => {
  const picker = MainPicker({ws,agents,workstreams,run:vi.fn()});
  const html = renderToStaticMarkup(picker);
  expect(html).toContain("Set Main…");
  expect(html).toContain('value="member"');
  expect(html).not.toContain('value="other"');
  picker.props.onChange({target:{value:"member"}});
  expect(patchWorkstream).toHaveBeenCalledExactlyOnceWith(ws.id, {mainAgentId:member.id});
  expect(addWorkstreamThread).not.toHaveBeenCalled();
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
