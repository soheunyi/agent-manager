// /api/hub-chats and /api/ideas/:id/hub-chat (see shared/hubChats.ts). Nothing here writes to a chat or to the hub.

import type http from "node:http";
import { hubChatRefusal, isHubChatProvider, type HubChatChoices, type HubChatConnectRequest, type HubChatLinkView } from "../shared/hubChats.ts";
import { uniqueId } from "../shared/hubProtocol.ts";
import type { HubChatReader } from "./hubChatReader.ts";
import type { IdeaHubChatStore } from "./ideaHubChats.ts";
import { RegistryError } from "./registry.ts";

export interface HubChatRouteContext {
  store: IdeaHubChatStore;
  reader: HubChatReader;
  refresh: () => Promise<void>;
  sendJson: (res: http.ServerResponse, status: number, body: unknown) => void;
  readJson: (req: http.IncomingMessage) => Promise<unknown>;
}

async function choices({ store, reader }: HubChatRouteContext): Promise<HubChatChoices> {
  if (!reader.configured) return { state: "off", reason: null, machines: [] };
  try {
    return { state: "ready", reason: null, machines: (await reader.read(store.list())).machines };
  } catch (err) {
    if (!(err instanceof RegistryError)) throw err;
    return { state: "unreachable", reason: err.message, machines: [] };
  }
}

function connectRequest(raw: unknown): HubChatConnectRequest {
  const { machine, enrollment, provider, session, replaces } = (raw ?? {}) as Partial<HubChatConnectRequest>;
  const id = (v: unknown) => v === null || (typeof v === "string" && uniqueId.test(v));
  if (typeof machine !== "string" || typeof enrollment !== "string" || !isHubChatProvider(provider) || typeof session !== "string" ||
      !replaces || !id(replaces.agentId) || !id(replaces.linkId)) throw new RegistryError(400, "machine, enrollment, provider, session and replaces are required");
  return { machine, enrollment, provider, session, replaces: { agentId: replaces.agentId, linkId: replaces.linkId } };
}

async function connect({ store, reader }: HubChatRouteContext, ideaId: string, raw: unknown): Promise<HubChatLinkView> {
  const { replaces, ...ref } = connectRequest(raw);
  const { host, machines } = await reader.read(store.list());
  const machine = machines.find((m) => m.machine === ref.machine);
  if (!machine) throw new RegistryError(409, "the hub does not share that machine with this computer");
  if (machine.enrollment !== ref.enrollment) throw new RegistryError(409, "that machine was enrolled again. Look at the list again and choose the chat there");
  if (machine.offline) throw new RegistryError(409, "that machine does not report to the hub now. Try again when it is back");
  const chat = machine.chats.find((c) => c.provider === ref.provider && c.session === ref.session);
  if (!chat) throw new RegistryError(409, "that chat is no longer in the hub's list");
  const refusal = hubChatRefusal(chat, ideaId);
  if (refusal) throw new RegistryError(409, `this chat cannot be connected. ${refusal}`);
  return reader.view(store.connect(ideaId, host, ref, chat.title ?? "Untitled chat", replaces));
}

/** Returns false when the path is not one of these. The caller checks the token first. */
export async function handleHubChatRoute(ctx: HubChatRouteContext, req: http.IncomingMessage, res: http.ServerResponse, url: URL, method: string): Promise<boolean> {
  const ideaId = /^\/api\/ideas\/([0-9a-f-]{36})\/hub-chat$/.exec(url.pathname)?.[1];
  if (!ideaId && url.pathname !== "/api/hub-chats") return false;
  try {
    if (!ideaId) {
      if (method !== "GET") throw new RegistryError(405, "method not allowed");
      ctx.sendJson(res, 200, await choices(ctx));
    } else if (method === "PUT") {
      if (!req.headers["content-type"]?.startsWith("application/json")) throw new RegistryError(415, "content-type must be application/json");
      const link = await connect(ctx, ideaId, await ctx.readJson(req));
      await ctx.refresh();
      ctx.sendJson(res, 200, link);
    } else if (method === "DELETE") {
      ctx.store.disconnect(ideaId, url.searchParams.get("link") ?? "");
      await ctx.refresh();
      ctx.sendJson(res, 200, { ideaId });
    } else throw new RegistryError(405, "method not allowed");
  } catch (err) {
    if (!(err instanceof RegistryError)) console.error("hub chat route failed:", (err as Error).name);
    ctx.sendJson(res, err instanceof RegistryError ? err.status : 500, { error: err instanceof RegistryError ? err.message : "the chat could not be read or saved" });
  }
  return true;
}
