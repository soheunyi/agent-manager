// Chats of other machines that a home hub knows, and their connection to an Idea on this computer.
//
// The hub answers POST /device/chats for one enrolled machine, and only about machines whose owner shared them with it
// (`scripts/hub-access.ts share`). A connection is a record on this computer. It gives the chat no message, no worker,
// no approval and no folder: those still follow the chats of this computer and the relay workflow.
//
//   GET    /api/hub-chats                    -> HubChatChoices, read from the hub now
//   PUT    /api/ideas/:id/hub-chat           HubChatConnectRequest -> HubChatLinkView
//   DELETE /api/ideas/:id/hub-chat?link=ID   -> { ideaId }

export const HUB_CHAT_PROVIDERS = ["codex-app", "claude-app", "agy-app"] as const;
export type HubChatProvider = (typeof HUB_CHAT_PROVIDERS)[number];
export const isHubChatProvider = (v: unknown): v is HubChatProvider => HUB_CHAT_PROVIDERS.includes(v as HubChatProvider);

/** What makes a chat the same chat. Its title is only for reading. */
export interface HubChatRef {
  machine: string;
  /** Fingerprint of the credential that the machine reports with. A machine enrolled again has another one. */
  enrollment: string;
  provider: HubChatProvider;
  session: string;
}

export interface HubChat {
  provider: HubChatProvider;
  session: string;
  /** Null when the hub cannot name it: only the hub's own chats have a title there. */
  title: string | null;
  lastActivityAt: number | null;
  status: string;
  /** What it already does on the hub. Such a chat cannot be connected. */
  role: "main" | "worker" | null;
  /** The Idea that it already works on there, or that was handed to it. */
  idea: string | null;
}

export interface HubMachine {
  machine: string;
  enrollment: string;
  /** The hub's clock at the last report, or null before the first. */
  received: number | null;
  offline: boolean;
  chats: HubChat[];
}

/** Body and answer of POST /device/chats. `linked` keeps chats in the list that were quiet for more than a day. */
export interface HubChatsRequest {
  machine: string;
  /** The connected chats, which the next reports should include. Left out by a question that only looks. */
  linked?: { machine: string; pane: string }[];
}
export interface HubChatsReply {
  viewer: string;
  machines: HubMachine[];
}

export type HubLinkState =
  /** Reported just now. */
  | "connected"
  /** The machine reports, but not this chat: archived, deleted, or not read yet. */
  | "missing"
  /** It became a Main, a worker or the chat of another Idea there. */
  | "taken"
  /** The machine was enrolled again, so nobody can say that it is the same one. */
  | "reenrolled"
  /** The machine has stopped reporting to the hub. */
  | "offline"
  /** The hub no longer shares this machine. */
  | "unshared"
  /** This computer has no answer from the hub. */
  | "unreachable"
  /** This computer is not set up for this hub (any more). */
  | "off";

export interface HubChatLinkView extends HubChatRef {
  linkId: string;
  title: string;
  linkedAt: number;
  state: HubLinkState;
}

export interface HubChatChoices {
  state: "off" | "unreachable" | "ready";
  reason: string | null;
  machines: HubMachine[];
}

export interface HubChatConnectRequest extends HubChatRef {
  /** What the page showed on the Idea. The server refuses when it changed since. */
  replaces: { agentId: string | null; linkId: string | null };
}

/** Why a chat cannot be connected to this Idea, or null. The page and the server use the same rule. */
export function hubChatRefusal(chat: HubChat, ideaId: string): string | null {
  if (chat.role === "main") return "It is the Main chat of a project there";
  if (chat.role === "worker") return "It is a worker there";
  if (chat.idea !== null && chat.idea !== ideaId) return "It is already connected to another agent there";
  return null;
}
