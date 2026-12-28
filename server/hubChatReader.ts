// This computer's side of /device/chats: asks the home hub which chats it may see, with the credential that this
// computer already reports with, and says how each connected chat stands. Reading only.

import fs from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { hubChatRefusal, isHubChatProvider, type HubChat, type HubChatLinkView, type HubChatsReply, type HubLinkState, type HubMachine } from "../shared/hubChats.ts";
import { machineName, uniqueId } from "../shared/hubProtocol.ts";
import type { HubChatRow } from "./ideaHubChats.ts";
import { RegistryError } from "./registry.ts";

export interface HubLink {
  /** DNS name of the hub on the private network. */
  host: string;
  /** The name that this computer is enrolled with. */
  machine: string;
  tokenFile: string;
}

export const hubLinkFile = () => path.join(homedir(), ".config", "agent-manager", "node", "map-link.json");
const EVERY_MS = 15_000;
const FRESH_MS = 60_000;
const MAX_REPLY = 1024 * 1024;

function readPrivate(file: string): string {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.uid !== process.getuid?.() || st.mode & 0o077 || st.size > 4096) throw new Error("private file required");
    return fs.readFileSync(fd, "utf8");
  } finally {
    fs.closeSync(fd);
  }
}

export function checkHubLink(link: HubLink): HubLink {
  const { host, machine, tokenFile } = link ?? {};
  if (typeof host !== "string" || !/^[a-z0-9-]+\.[a-z0-9-]+\.ts\.net$/.test(host) || typeof machine !== "string" || !machineName.test(machine) ||
      typeof tokenFile !== "string" || !path.isAbsolute(tokenFile)) throw new Error("Expected HUB_DNS MACHINE and an absolute TOKEN_FILE");
  return { host, machine, tokenFile };
}

export function readDeviceToken(file: string): string {
  const token = readPrivate(file).trim();
  if (!/^amd_[a-f0-9]{64}$/.test(token)) throw new Error("Invalid device credential");
  return token;
}

/** Null while this computer is not set up for a hub. A damaged file counts as such, and never as another hub. */
export function readHubLink(file = hubLinkFile()): HubLink | null {
  try {
    return checkHubLink(JSON.parse(readPrivate(file)) as HubLink);
  } catch {
    return null;
  }
}

const titleOf = (v: unknown): string | null =>
  typeof v === "string" ? v.replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]+/g, " ").trim().slice(0, 200) || null : null;
const timeOf = (v: unknown): number | null => (Number.isSafeInteger(v) && (v as number) > 0 ? (v as number) : null);

export function parseHubChats(raw: unknown, viewer: string): HubMachine[] {
  const bad = () => new RegistryError(502, "the hub sent a list that this version cannot read");
  const text = (v: unknown, form: RegExp) => typeof v === "string" && form.test(v);
  const { viewer: named, machines } = (raw ?? {}) as Partial<HubChatsReply>;
  if (named !== viewer || !Array.isArray(machines) || machines.length > 64) throw bad();
  const names = new Set<string>();
  return machines.map((m) => {
    if (!text(m?.machine, machineName) || m.machine === viewer || names.has(m.machine) || !text(m.enrollment, /^[a-f0-9]{64}$/) ||
        typeof m.offline !== "boolean" || !Array.isArray(m.chats) || m.chats.length > 256) throw bad();
    names.add(m.machine);
    const panes = new Set<string>();
    const chats = m.chats.map((c): HubChat => {
      const pane = `${c?.provider}:${c?.session}`;
      if (!isHubChatProvider(c?.provider) || !text(c.session, /^[a-zA-Z0-9_-]{1,120}$/) || panes.has(pane) ||
          ![null, "main", "worker"].includes(c.role) || (c.idea !== null && !text(c.idea, uniqueId))) throw bad();
      panes.add(pane);
      return { provider: c.provider, session: c.session, status: String(c.status).slice(0, 20), title: titleOf(c.title), lastActivityAt: timeOf(c.lastActivityAt), role: c.role, idea: c.idea };
    });
    return { machine: m.machine, enrollment: m.enrollment, received: timeOf(m.received), offline: m.offline, chats };
  });
}

type Linked = Pick<HubChatRow, "hub" | "machine" | "provider" | "session">;
interface Answer {
  host: string;
  at: number;
  machines: HubMachine[];
}

export class HubChatReader {
  private readonly link: () => HubLink | null;
  private readonly send: typeof fetch;
  private readonly now: () => number;
  private answer: Answer | null = null;
  private triedAt = -Infinity;
  private busy = false;
  /** Questions are numbered, so that a slow early answer never replaces a later one. */
  private asked = 0;
  private kept = 0;

  constructor(opts: { link?: () => HubLink | null; send?: typeof fetch; now?: () => number } = {}) {
    this.link = opts.link ?? readHubLink;
    this.send = opts.send ?? ((...args) => fetch(...args));
    this.now = opts.now ?? Date.now;
  }

  get configured(): boolean {
    return this.link() !== null;
  }

  /**
   * Asks the hub now. Connecting a chat always goes through here, never through an earlier answer.
   * Without `linked` the hub keeps the connected chats that it already knows of.
   */
  async read(linked?: readonly Linked[]): Promise<Answer> {
    const turn = ++this.asked;
    const link = this.link();
    if (!link) throw new RegistryError(409, "this computer is not set up to read chats of a home hub");
    this.triedAt = this.now();
    let token: string;
    try {
      token = readDeviceToken(link.tokenFile);
    } catch {
      throw new RegistryError(502, "the hub credential of this computer cannot be read");
    }
    const asked = linked?.filter((l) => l.hub === link.host).slice(0, 256).map((l) => ({ machine: l.machine, pane: `${l.provider}:${l.session}` }));
    let res: Response;
    try {
      res = await this.send(`https://${link.host}:8443/device/chats`, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(8_000),
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ machine: link.machine, linked: asked }),
      });
    } catch {
      throw new RegistryError(502, "the hub did not answer");
    }
    if (res.status === 404) throw new RegistryError(502, "the hub runs an earlier version that cannot list its chats");
    if (!res.ok) throw new RegistryError(502, "the hub refused this computer");
    let raw: unknown;
    try {
      const text = await res.text();
      raw = text.length <= MAX_REPLY ? JSON.parse(text) : null;
    } catch {
      raw = null;
    }
    const answer = { host: link.host, at: this.now(), machines: parseHubChats(raw, link.machine) };
    if (turn > this.kept) {
      this.kept = turn;
      this.answer = answer;
    }
    return answer;
  }

  /** Runs beside the 5 s refresh. It asks only while a chat is connected. */
  poll(linked: readonly Linked[], changed: () => void): void {
    if (this.busy || !linked.length || this.now() - this.triedAt < EVERY_MS) return;
    const host = this.link()?.host;
    if (!linked.some((l) => l.hub === host)) return;
    this.busy = true;
    this.read(linked).catch(() => {}).finally(() => {
      this.busy = false;
      changed();
    });
  }

  view(row: HubChatRow): HubChatLinkView {
    const { ideaId, hub: _hub, ...link } = row;
    const { state, chat } = this.stateOf(row, ideaId);
    return { ...link, title: chat?.title ?? row.title, state };
  }

  private stateOf(row: HubChatRow, ideaId: string): { state: HubLinkState; chat?: HubChat } {
    if (this.link()?.host !== row.hub) return { state: "off" };
    if (!this.answer || this.answer.host !== row.hub || this.now() - this.answer.at >= FRESH_MS) return { state: "unreachable" };
    const machine = this.answer.machines.find((m) => m.machine === row.machine);
    if (!machine) return { state: "unshared" };
    if (machine.enrollment !== row.enrollment) return { state: "reenrolled" };
    if (machine.offline) return { state: "offline" };
    const chat = machine.chats.find((c) => c.provider === row.provider && c.session === row.session);
    if (!chat) return { state: "missing" };
    return { state: hubChatRefusal(chat, ideaId) ? "taken" : "connected", chat };
  }
}
