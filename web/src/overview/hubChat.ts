// Words for the chats of other machines: where they run, how a connection stands and why one cannot be chosen.

import { hubChatRefusal, type HubChat, type HubChatLinkView, type HubMachine } from "../../../shared/hubChats.ts";
import type { IdeaView } from "../../../shared/types.ts";
import { kindName, since } from "./model.ts";

export const machineLabel = (machine: string): string => (machine === "hub" ? "Hub Mac" : machine);
/** "The Hub Mac", but "Cpu-box" for a machine that is called by its own name. */
const subject = (machine: string): string => (machine === "hub" ? "The Hub Mac" : machine);
export const appOf = (provider: string): string => kindName({ kind: provider.replace(/-app$/, "") });

/** A few words for the head of an Idea and its card on the map. */
export function hubChatShort(link: HubChatLinkView): string {
  const how: Record<HubChatLinkView["state"], string> = {
    connected: "connected", missing: "not reported", taken: "in other use", reenrolled: "choose it again",
    offline: "offline", unshared: "no access", unreachable: "hub not reached", off: "not set up",
  };
  return `${machineLabel(link.machine)}, ${how[link.state]}`;
}

export function hubChatStatus(link: HubChatLinkView): string {
  const m = subject(link.machine);
  switch (link.state) {
    case "connected": return `${m} reports this chat.`;
    case "missing": return `${m} reports, but not this chat. It can be archived or deleted${link.provider === "agy-app" ? ", or quiet for more than a day" : ""}. The connection stays.`;
    case "taken": return `This chat now has other work on ${machineLabel(link.machine)}, as a Main, a worker or the connected chat of another agent. The connection stays, but you may want another chat.`;
    case "reenrolled": return `${m} was registered with the hub again, so this page cannot tell whether this is still the same chat. Choose it again to go on.`;
    case "offline": return `${m} has stopped reporting. The connection stays and comes back with it.`;
    case "unshared": return `The hub no longer shares the chats of ${machineLabel(link.machine)} with this computer. The connection stays.`;
    case "unreachable": return "This computer has no answer from the hub now. The connection stays.";
    case "off": return "This computer is not set up for the hub that has this chat. The connection stays.";
  }
}

export interface HubChatOption {
  chat: HubChat;
  title: string;
  note: string;
  /** False when it cannot be connected here. The note says why. */
  free: boolean;
}

export function hubChatOptions(machine: HubMachine, ideaId: string, ideas: readonly IdeaView[], now: number): HubChatOption[] {
  return machine.chats
    .map((chat): HubChatOption => {
      const holder = ideas.find((i) => i.hubChat && i.hubChat.state !== "off" && i.hubChat.machine === machine.machine && i.hubChat.provider === chat.provider && i.hubChat.session === chat.session);
      // The same chat of a machine that was registered again can be chosen again on its own Idea.
      const here = holder?.id === ideaId;
      const taken = holder && !here ? `Connected to ${holder.name}`
        : here && holder.hubChat!.enrollment === machine.enrollment ? "Connected here" : hubChatRefusal(chat, ideaId);
      const when = chat.lastActivityAt ? since(now - chat.lastActivityAt) : null;
      const note = [[appOf(chat.provider), when].filter(Boolean).join(", "), chat.title ? null : `ID ends in ${chat.session.slice(-6)}`, taken].filter(Boolean).join(". ");
      return { chat, title: chat.title ?? "Untitled chat", note, free: !taken };
    })
    .sort((a, b) => Number(b.free) - Number(a.free) || (b.chat.lastActivityAt ?? 0) - (a.chat.lastActivityAt ?? 0));
}
