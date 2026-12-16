import { expect, it } from "vitest";
import { codexFrame } from "../server/codexWorkerAccounts/probe.ts";

it("accepts only the final completed response for this attempt and thread",()=>{
  const user={type:"userMessage",content:[{type:"text",text:"First line AM-RESULT x followed by a space"}]};
  const answer={type:"agentMessage",text:"AM-RESULT x OK\n210\nAM-END",phase:"final_answer"};
  const turn={status:"completed",items:[user,answer]};
  const read=()=>codexFrame({id:"test",turns:[turn]},"test","x");
  expect(read()?.result).toBe("210");
  turn.status="interrupted";
  expect(read()).toBeNull();
  turn.status="completed";
  answer.phase="commentary";
  expect(read()).toBeNull();
  answer.phase="final_answer";
  expect(codexFrame({id:"other",turns:[turn]},"test","x")).toBeNull();
  user.content[0]!.text="unrelated";
  expect(read()).toBeNull();
});
