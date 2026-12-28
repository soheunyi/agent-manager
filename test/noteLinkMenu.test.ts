// "Link this note to" offers Main and the agents that still work. A finished one shows only on a note that is linked to it.
import { describe, expect, it } from "vitest";
import type { IdeaView } from "../shared/types.ts";
import { linkGroups, linkPlaces } from "../web/src/research/linkPlaces.ts";

type Agent = Pick<IdeaView, "id" | "name" | "status" | "pending">;
const agent = (id: string, status: IdeaView["status"], pending: IdeaView["pending"] = null): Agent => ({ id, name: `Agent ${id}`, status, pending });

const places = linkPlaces("ws", [
  agent("finished", "done"),
  agent("idle", "open"),
  agent("busy", "active"),
  agent("closing", "active", "done"),
  agent("proposed", "open", "new"),
  agent("given-up", "dropped"),
]);
const menu = (linked: string[]) => linkGroups(places, linked).map((group) => group.map((row) => `${row.linked ? "✓ " : ""}${row.label}`));

describe("the menu that links a note", () => {
  it("offers Main and the open and active agents, and no proposed, done or dropped one", () => {
    expect(menu([])).toEqual([["Main", "Agent idle", "Agent busy", "Agent closing"], []]);
  });

  it("puts a finished agent last on a note that is linked to it, with its state and a check", () => {
    expect(menu(["finished", "busy", "given-up"])).toEqual([
      ["Main", "Agent idle", "✓ Agent busy", "Agent closing"],
      ["✓ Agent finished (done)", "✓ Agent given-up (dropped)"],
    ]);
  });

  it("does not offer a finished agent again once its link is gone", () => {
    expect(menu(["finished"])[1]).toEqual(["✓ Agent finished (done)"]);
    expect(menu([])[1]).toEqual([]);
  });
});
