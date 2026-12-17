import { expect, it, vi } from "vitest";
import { ExecutionStore } from "../server/executionStore.ts";
import * as caller from "../server/ideaCaller.ts";
import { ideaMapRequests, initializeMapReceipts } from "../server/ideaMapRequests.ts";
import { ideaOwners, initializeIdeaPins, pinIdeaOwner } from "../server/ideaOwnership.ts";
import { IdeaRequests } from "../server/ideaRequests.ts";
import { Registry } from "../server/registry.ts";
import { view } from "./helpers.ts";

const id = "12345678-1234-1234-1234-123456789abc";
it.each(["claude", "agy"] as const)("routes verified %s map commands to the pinned Idea", async kind => {
  vi.useFakeTimers();
  const registry = new Registry(":memory:");
  const db = registry.getDatabase();
  initializeIdeaPins(db);
  initializeMapReceipts(db);
  const policy = { instance: "test", enabledLocal: () => true, primary: () => false,
    claude: () => true, agy: () => true };
  const owners = ideaOwners(db, policy);
  const store = new ExecutionStore(":memory:", { deliveryTarget: owners.target });
  try {
    const threadId = kind === "agy" ? "agy:" + id : "local_" + id;
    const main = view({key:"codex-app:main", source:"codex-app", kind:"codex"});
    const chat = view({key:kind+"-app:"+(kind === "agy" ? id : threadId), source:`${kind}-app`, kind});
    const rows = registry.reconcile([main, chat], 1, true);
    const agent = rows.get(chat.key)!.id;
    const workstream = registry.createWorkstream("Test", rows.get(main.key)!.id).id;
    const idea = registry.addIdea(workstream, "Parent", "", "user", false).id;
    registry.setAgentIdea(agent, idea, "user");
    const target = { agent, workstream, idea, threadId };
    const binding = { ...target, generation: pinIdeaOwner(db, policy, target) };
    // Provider transcript and hook validation are exercised in the native caller suites.
    vi.spyOn(caller, "prepareIdeaProof").mockImplementation(async (_, raw) => ({
      marker: "test", acceptHook: () => false,
      verify: async () => ({binding, raw, turnId:"turn", itemId:"call"})
    }));
    const issue = vi.fn();
    const reply = vi.fn(async () => true);
    const service = new IdeaRequests({ lookup: owners.byThread, store, map: ideaMapRequests(registry, store, owners),
      local: { submit: vi.fn(), cancel: vi.fn() }, schedule: vi.fn(), reply, issue });
    async function send(command: object) {
      const result = await service.receive("test", "Bearer test", {thread:threadId, raw:JSON.stringify(command)});
      if (result.status !== 202) throw Error("map command rejected");
      await vi.advanceTimersByTimeAsync(100);
      await result.settled;
    }
    await send({op:"record-finding", key:"f", text:"Tested"});
    expect(registry.findings(idea)).toMatchObject([{by:agent, text:"Tested"}]);
    const child = {op:"propose-child", key:"p", name:"Child", description:"Explore", why:"Separate"};
    await send(child);
    await send(child);
    expect(registry.listIdeas().filter(i => i.parent_id === idea)).toMatchObject([{pending:"new", proposed_by:agent}]);
    await send({op:"propose-status", key:"s", status:"done", why:"Finished"});
    expect(registry.getIdea(idea)).toMatchObject({pending:"done", status:"open"});
    expect(reply).toHaveBeenCalledTimes(4);
    expect(issue).not.toHaveBeenCalled();
  } finally {
    vi.restoreAllMocks();
    vi.useRealTimers();
    store.close();
    registry.close();
  }
});
