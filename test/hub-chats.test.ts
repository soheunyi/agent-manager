// Two machines in one process: a hub with its real control listener, and a laptop registry that asks it through HTTP.
// Nothing here reads a real chat, a real credential or the network.
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it } from "vitest";
import { relayOwnerCommand } from "../scripts/hub-relay-owner.ts";
import { hubEnvironment } from "../scripts/hub.ts";
import { HubChatReader, parseHubChats, type HubLink } from "../server/hubChatReader.ts";
import { handleHubChatRoute } from "../server/hubChatRoutes.ts";
import { localChats, type LocalChat } from "../server/hubChats.ts";
import { createHubControl } from "../server/hubControl.ts";
import { HubStore } from "../server/hubStore.ts";
import { loadPhoneProjectionConfig } from "../server/phoneServer.ts";
import { Registry } from "../server/registry.ts";
import { backupRegistry, verifyBackup } from "../server/registryBackup.ts";
import type { HubChatChoices, HubChatConnectRequest, HubChatLinkView, HubMachine } from "../shared/hubChats.ts";
import type { HubAgent } from "../shared/hubProtocol.ts";
import type { PlaceIndex } from "../shared/places.ts";
import type { AgentView, IdeaView } from "../shared/types.ts";
import { hubChatOptions } from "../web/src/overview/hubChat.ts";

const HOST = "hub-mac.tail.ts.net";
const USER = "trusted@example.org";
const report = (provider: string, session: string, status: HubAgent["status"] = "recent"): HubAgent =>
  ({ provider, session, pane: provider.endsWith("-app") ? `${provider}:${session}` : "w1:p1", revision: "r1", status });

let dir: string;
let hubStore: HubStore;
let control: http.Server;
let port: number;
let laptopToken: string;
let hubToken: string;
let link: HubLink | null;
let reachable: boolean;
let clock: number;
let registry: Registry;
let reader: HubChatReader;
let titles: Map<string, LocalChat>;
let hubPhones: Registry;

/** The private network: the same request, but to the loopback listener behind the proxy that names the user. */
const send = ((input: string, init: RequestInit) => new Promise<Response>((resolve, reject) => {
  if (!reachable) return reject(new Error("offline"));
  const url = new URL(input);
  const req = http.request({ host: "127.0.0.1", port, path: url.pathname, method: init.method,
    headers: { ...(init.headers as Record<string, string>), host: url.host, "tailscale-user-login": USER } }, (res) => {
    let data = "";
    res.setEncoding("utf8").on("data", (d) => (data += d)).on("end", () => resolve(new Response(data, { status: res.statusCode! })));
  });
  req.on("error", reject);
  req.end(init.body as string);
})) as unknown as typeof fetch;

const hubReports = (...agents: HubAgent[]) => hubStore.poll(hubToken, agents, [], () => true);
const tokenFile = () => join(dir, "laptop.credential");
function useToken(token: string) {
  writeFileSync(tokenFile(), `${token}\n`, { mode: 0o600 });
  chmodSync(tokenFile(), 0o600);
}
const openRegistry = () => new Registry(join(dir, "registry.db"));

async function call<T>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T & { error?: string } }> {
  let out: { status: number; body: unknown } | undefined;
  const handled = await handleHubChatRoute({
    store: registry.hubChats, reader, refresh: async () => {},
    sendJson: (_res, status, value) => (out = { status, body: value }), readJson: async () => body,
  }, { headers: { "content-type": "application/json" } } as http.IncomingMessage, {} as http.ServerResponse, new URL(path, "http://x"), method);
  expect(handled).toBe(true);
  return out as { status: number; body: T & { error?: string } };
}
const choices = async () => (await call<HubChatChoices>("GET", "/api/hub-chats")).body;
const hubMac = async () => (await choices()).machines.find((m) => m.machine === "hub")!;
const connect = (idea: string, m: HubMachine, provider: string, session: string, replaces: HubChatConnectRequest["replaces"] = { agentId: null, linkId: null }) =>
  call<HubChatLinkView>("PUT", `/api/ideas/${idea}/hub-chat`, { machine: m.machine, enrollment: m.enrollment, provider, session, replaces });
const linkOf = (idea: string) => {
  const row = registry.hubChats.list().find((r) => r.ideaId === idea);
  return row && reader.view(row);
};

function localChat(session: string): string {
  const view = { key: `claude-app:${session}`, id: "", source: "claude-app", kind: "claude", title: "A chat of the laptop", status: "recent", projects: [],
    lastActivityAt: Date.now(), firstSeenAt: Date.now(), role: "unassigned", roleNote: "", parentKey: null, parentSource: null, app: { id: session, model: null } } as unknown as AgentView;
  return registry.reconcile([view], Date.now(), true).get(view.key)!.id;
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "am-hub-chats-"));
  hubStore = new HubStore(join(dir, "devices.db"), { relayFile: join(dir, "relay-owners.db") });
  hubPhones = new Registry(":memory:");
  const config = loadPhoneProjectionConfig(hubEnvironment({ BackendState: "Running", Self: { Online: true, DNSName: HOST } }, USER));
  control = createHubControl(config, hubPhones.phoneCredentials, hubStore);
  control.listen(0, "127.0.0.1");
  await once(control, "listening");
  port = (control.address() as { port: number }).port;
  laptopToken = hubStore.enroll("laptop");
  hubToken = hubStore.enroll("hub");
  hubStore.shareChats("hub", "laptop");
  titles = new Map([
    ["codex-app:c1", { title: "Mel filters", lastActivityAt: 1000, role: null, idea: null }],
    ["claude-app:local_a", { title: "Mel filters", lastActivityAt: 2000, role: null, idea: null }],
  ]);
  hubStore.localChats = () => titles;
  hubReports(report("codex-app", "c1"), report("claude-app", "local_a", "working"), report("agy-app", "g1"), report("codex", "pane-session"));
  useToken(laptopToken);
  link = { host: HOST, machine: "laptop", tokenFile: tokenFile() };
  reachable = true;
  clock = Date.now();
  registry = openRegistry();
  reader = new HubChatReader({ link: () => link, send, now: () => clock });
});
afterEach(() => {
  control.close();
  control.closeAllConnections();
  hubStore.close();
  hubPhones.close();
  registry.close();
  rmSync(dir, { recursive: true, force: true });
});

function newIdea(name: string) {
  const ws = registry.listWorkstreams()[0]?.id ?? registry.createWorkstream("Bird calls").id;
  return registry.addIdea(ws, name, "", "user", false).id;
}

it("lists the hub's desktop chats by their real identifiers, connects one, and keeps it after a restart", async () => {
  const idea = newIdea("Filters");
  const m = await hubMac();
  expect(m).toMatchObject({ offline: false, enrollment: expect.stringMatching(/^[a-f0-9]{64}$/) });
  expect(m.chats.map((c) => [c.provider, c.session, c.title])).toEqual([["codex-app", "c1", "Mel filters"], ["claude-app", "local_a", "Mel filters"], ["agy-app", "g1", null]]);

  const done = await connect(idea, m, "claude-app", "local_a");
  expect(done).toMatchObject({ status: 200, body: { machine: "hub", enrollment: m.enrollment, provider: "claude-app", session: "local_a", state: "connected" } });

  registry.close();
  registry = openRegistry();
  reader = new HubChatReader({ link: () => link, send, now: () => clock });
  // Until the first answer after a restart nobody knows how it stands, and the page says so.
  expect(linkOf(idea)).toMatchObject({ linkId: done.body.linkId, session: "local_a", title: "Mel filters", state: "unreachable" });
  await choices();
  expect(linkOf(idea)!.state).toBe("connected");

  expect((await call("DELETE", `/api/ideas/${idea}/hub-chat?link=${randomUUID()}`)).status).toBe(409);
  expect(linkOf(idea)).toBeDefined();
  reachable = false; // it works without the hub
  expect((await call("DELETE", `/api/ideas/${idea}/hub-chat?link=${done.body.linkId}`)).status).toBe(200);
  expect(linkOf(idea)).toBeUndefined();
  expect((await call("DELETE", `/api/ideas/${idea}/hub-chat?link=${done.body.linkId}`)).status).toBe(409);
});

it("gives a connected chat nothing but the connection", async () => {
  const idea = newIdea("Filters");
  const db = registry.getDatabase();
  const others = () => db.prepare("select name from sqlite_master where type = 'table' and name not in ('idea_remote_chats') and name not glob 'sqlite_*' and name not glob '*_fts*'").all()
    .map(({ name }) => [name, JSON.stringify(db.prepare(`select * from "${String(name)}"`).all())]);
  const before = others();
  const reports = JSON.stringify(hubStore.poll(hubToken, [report("codex-app", "c1")], [], () => true));
  const m = await hubMac();
  await connect(idea, m, "codex-app", "c1");
  expect(others()).toEqual(before);
  // The next report of the hub gets no command. It is only asked to keep reporting that chat.
  expect(JSON.parse(reports)).toEqual({ machine: "hub", commands: [] });
  await choices();
  expect(hubReports(report("codex-app", "c1"))).toEqual({ machine: "hub", commands: [], lookup: ["codex-app:c1"] });
});

it("shows a machine only to those it is shared with, and stops with the share or either enrollment", async () => {
  const cpu = hubStore.enroll("cpu");
  hubStore.poll(cpu, [report("codex-app", "secret")], [], () => true);
  expect((await choices()).machines.map((m) => m.machine)).toEqual(["hub"]);
  useToken(cpu); // another machine's credential cannot ask as the laptop
  expect(await choices()).toMatchObject({ state: "unreachable", machines: [] });
  link = { ...link!, machine: "cpu" };
  expect(await choices()).toMatchObject({ state: "ready", machines: [] });

  link = { ...link!, machine: "laptop" };
  useToken(laptopToken);
  const idea = newIdea("Filters");
  await connect(idea, await hubMac(), "codex-app", "c1");
  await choices();
  hubStore.unshareChats("hub", "laptop");
  expect(hubReports(report("codex-app", "c1")).lookup).toBeUndefined();
  expect((await choices()).machines).toEqual([]);
  expect(linkOf(idea)!.state).toBe("unshared");
  hubStore.shareChats("hub", "laptop");
  hubStore.revoke("laptop");
  expect((await choices()).state).toBe("unreachable");
  hubStore.enroll("laptop");
  expect(() => hubStore.shareChats("hub", "hub")).toThrow();
  expect(() => hubStore.shareChats("nobody", "laptop")).toThrow();
});

it("answers only a device credential behind the trusted proxy", async () => {
  const ask = (headers: Record<string, string>, body: unknown = { machine: "laptop", linked: [] }) => new Promise<number>((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: "/device/chats", method: "POST",
      headers: { host: `${HOST}:8443`, "tailscale-user-login": USER, "content-type": "application/json", authorization: `Bearer ${laptopToken}`, ...headers } },
      (res) => { res.resume(); resolve(res.statusCode!); });
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });
  expect(await ask({})).toBe(200);
  expect(await ask({ authorization: "Bearer nothing" })).toBe(401);
  expect(await ask({ origin: `https://${HOST}:8443` })).toBe(401);
  expect(await ask({ cookie: "am_phone_token=x" })).toBe(401);
  expect(await ask({ "tailscale-user-login": "other@example.org" })).toBe(403);
  expect(await ask({}, { machine: "hub", linked: [] })).toBe(403);
  expect(await ask({}, { machine: "laptop", linked: [{ machine: "hub", pane: "w1:p1" }] })).toBe(403);
});

it("refuses a Main, a worker, a chat of another Idea and one that is connected elsewhere", async () => {
  const [a, b] = [newIdea("A"), newIdea("B")];
  titles.set("codex-app:c1", { ...titles.get("codex-app:c1")!, role: "main" });
  let m = await hubMac();
  expect(await connect(a, m, "codex-app", "c1")).toMatchObject({ status: 409, body: { error: expect.stringContaining("Main chat") } });
  titles.set("codex-app:c1", { ...titles.get("codex-app:c1")!, role: "worker" });
  expect((await connect(a, m, "codex-app", "c1")).body.error).toContain("worker");
  titles.set("codex-app:c1", { ...titles.get("codex-app:c1")!, role: null, idea: randomUUID() });
  expect((await connect(a, m, "codex-app", "c1")).body.error).toContain("another agent");

  // A task handed to the hub belongs to its own Idea, and that one can show it.
  const ledger = new DatabaseSync(join(dir, "relay-owners.db"));
  const tree = randomUUID();
  relayOwnerCommand(ledger, ["register", tree, b, "hub"]);
  relayOwnerCommand(ledger, ["bind", tree, "0", "hub", "claude-app:local_a"]);
  ledger.close();
  m = await hubMac();
  expect((await connect(a, m, "claude-app", "local_a")).status).toBe(409);
  expect((await connect(b, m, "claude-app", "local_a")).status).toBe(200);

  expect((await connect(a, m, "agy-app", "g1")).status).toBe(200);
  const again = await connect(b, m, "agy-app", "g1", { agentId: null, linkId: linkOf(b)!.linkId });
  expect(again).toMatchObject({ status: 409, body: { error: expect.stringContaining('"A"') } });
  expect(linkOf(b)!.session).toBe("local_a");

  // It can also get other work after it was connected.
  titles.set("agy-app:g1", { title: "x", lastActivityAt: 1, role: "main", idea: null });
  await choices();
  expect(linkOf(a)!.state).toBe("taken");
});

it("refuses an invented, vanished or offline chat, and an Idea that cannot take one", async () => {
  const idea = newIdea("Filters");
  const m = await hubMac();
  for (const [provider, session] of [["codex-app", "made-up"], ["claude-app", "c1"], ["codex", "pane-session"]]) {
    expect((await connect(idea, m, provider!, session!)).status).toBeGreaterThanOrEqual(400);
  }
  expect((await connect(idea, { ...m, machine: "laptop" }, "codex-app", "c1")).status).toBe(409);
  hubReports(report("claude-app", "local_a"));
  expect((await connect(idea, m, "codex-app", "c1")).body.error).toContain("no longer");
  reachable = false;
  expect((await connect(idea, m, "claude-app", "local_a")).status).toBe(502);
  reachable = true;
  const db = new DatabaseSync(join(dir, "devices.db"));
  db.prepare("UPDATE devices SET received=? WHERE machine='hub'").run(Date.now() - 46_000);
  db.close();
  expect((await connect(idea, m, "claude-app", "local_a")).body.error).toContain("does not report");
  hubReports(report("claude-app", "local_a"));
  expect((await connect(randomUUID(), m, "claude-app", "local_a")).status).toBe(404);
  const proposed = registry.addIdea(registry.listWorkstreams()[0]!.id, "Proposed", "", "some-agent", true);
  expect((await connect(proposed.id, m, "claude-app", "local_a")).body.error).toContain("accept this Idea");
  expect(registry.hubChats.list()).toEqual([]);
});

it("keeps the connection through every outage and never moves it to a machine that was enrolled again", async () => {
  const idea = newIdea("Filters");
  const first = await hubMac();
  await connect(idea, first, "codex-app", "c1");
  await choices();

  reachable = false;
  clock += 61_000;
  expect(linkOf(idea)!.state).toBe("unreachable");
  link = null;
  expect(linkOf(idea)!.state).toBe("off");
  link = { host: "other.tail.ts.net", machine: "laptop", tokenFile: tokenFile() };
  expect(linkOf(idea)!.state).toBe("off");
  link = { ...link, host: HOST };
  reachable = true;

  hubReports(report("claude-app", "local_a"));
  await choices();
  expect(linkOf(idea)!.state).toBe("missing");
  const db = new DatabaseSync(join(dir, "devices.db"));
  db.prepare("UPDATE devices SET received=? WHERE machine='hub'").run(Date.now() - 46_000);
  db.close();
  await choices();
  expect(linkOf(idea)!.state).toBe("offline");

  // The same name, the same session ID and the same title, but another credential.
  hubStore.revoke("hub");
  hubToken = hubStore.enroll("hub");
  hubStore.shareChats("hub", "laptop");
  hubReports(report("codex-app", "c1"));
  const second = await hubMac();
  expect(second.enrollment).not.toBe(first.enrollment);
  expect(linkOf(idea)).toMatchObject({ state: "reenrolled", enrollment: first.enrollment });
  const old = linkOf(idea)!.linkId;
  expect((await connect(idea, first, "codex-app", "c1", { agentId: null, linkId: old })).body.error).toContain("enrolled again");
  expect((await connect(newIdea("Other"), second, "codex-app", "c1")).status).toBe(409);
  expect((await connect(idea, second, "codex-app", "c1", { agentId: null, linkId: old })).status).toBe(200);
  expect(linkOf(idea)).toMatchObject({ state: "connected", enrollment: second.enrollment });
});

it("lets one of two changes win, and says so to the other", async () => {
  const idea = newIdea("Filters");
  const m = await hubMac();
  const both = await Promise.all([connect(idea, m, "codex-app", "c1"), connect(idea, m, "claude-app", "local_a")]);
  expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
  expect(registry.hubChats.list()).toHaveLength(1);
});

it("replaces a chat of this computer only when the page showed it, and gives way to one", async () => {
  const idea = newIdea("Filters");
  // The first chat of a workstream becomes its Main, and a Main never leaves with its Idea.
  registry.addThread(registry.listWorkstreams()[0]!.id, localChat("local_main"));
  const agent = localChat("local_laptop");
  registry.setAgentIdea(agent, idea, "user");
  const m = await hubMac();
  expect((await connect(idea, m, "codex-app", "c1")).body.error).toContain("under Activity");
  expect(registry.agentIdeas().get(agent)).toBe(idea);

  expect((await connect(idea, m, "codex-app", "c1", { agentId: agent, linkId: null })).status).toBe(200);
  expect(registry.agentIdeas().has(agent)).toBe(false);
  expect(registry.workstreamOf(agent)).toBeNull();

  registry.setAgentIdea(agent, idea, "user");
  expect(linkOf(idea)).toBeUndefined();
  expect(registry.agentIdeas().get(agent)).toBe(idea);

  // Removing a chat under Activity takes it out of the workstream but leaves its Idea. The advice in the error has to work.
  registry.removeThread(registry.workstreamOf(agent)!, agent);
  expect(registry.agentIdeas().get(agent)).toBe(idea);
  expect((await connect(idea, m, "claude-app", "local_a")).status).toBe(200);
  expect(registry.agentIdeas().has(agent)).toBe(false);

  // A worker of the Idea leaves the connection alone.
  const other = newIdea("Other");
  await connect(other, m, "codex-app", "c1");
  const worker = localChat("local_worker");
  registry.setAgentIdea(worker, other, agent);
  expect(linkOf(other)).toBeDefined();
  expect((await connect(other, m, "agy-app", "g1", { agentId: worker, linkId: linkOf(other)!.linkId })).body.error).toContain("did not connect");

  // A chat that left the workstream but keeps its Idea still shows on the page, and gives way.
  const third = newIdea("Third");
  registry.setAgentIdea(agent, third, "user");
  registry.removeThread(registry.workstreamOf(agent)!, agent);
  expect((await connect(third, m, "agy-app", "g1", { agentId: agent, linkId: null })).status).toBe(200);
  expect(registry.agentIdeas().has(agent)).toBe(false);
});

it("goes with its Idea or workstream", async () => {
  const [a, b] = [newIdea("A"), newIdea("B")];
  const m = await hubMac();
  await connect(a, m, "codex-app", "c1");
  await connect(b, m, "claude-app", "local_a");
  registry.deleteIdea(a);
  expect(registry.hubChats.list().map((r) => r.ideaId)).toEqual([b]);
  // An older release deletes only what it knows. What it leaves must not keep the chat.
  registry.getDatabase().prepare("delete from ideas where id = ?").run(b);
  expect(registry.hubChats.list()).toEqual([]);
  const c = newIdea("C");
  expect((await connect(c, m, "claude-app", "local_a")).status).toBe(200);
  registry.deleteWorkstream(registry.listWorkstreams()[0]!.id);
  expect(registry.hubChats.list()).toEqual([]);
});

it("sends what the hub knows from its own disk with the hub's own reports only", async () => {
  titles.set("codex-app:c1", { title: "Private title", lastActivityAt: 1000, role: "main", idea: null });
  const cpu = hubStore.enroll("cpu");
  hubStore.shareChats("cpu", "laptop");
  hubStore.poll(cpu, [report("codex-app", "c1")], [], () => true);
  const read = (home?: string) => hubStore.chats(laptopToken, "laptop", [], Date.now(), home).machines
    .map((m) => [m.machine, ...m.chats.filter((c) => c.session === "c1").flatMap((c) => [c.title, c.role])]);
  expect(read()).toEqual([["cpu", null, null], ["hub", "Private title", "main"]]);
  hubStore.unshareChats("hub", "laptop"); // not even when the hub itself is not shared
  expect(read()).toEqual([["cpu", null, null]]);
  hubStore.shareChats("hub", "laptop");
  const pinned = (await choices()).machines.find((m) => m.machine === "cpu")!.enrollment;
  expect(read(pinned)).toEqual([["cpu", "Private title", "main"], ["hub", null, null]]);

  titles.clear();
  const { machines } = await choices();
  const [a, b] = [newIdea("A"), newIdea("B")];
  expect((await connect(a, machines[0]!, "codex-app", "c1")).status).toBe(200);
  expect((await connect(b, machines[1]!, "codex-app", "c1")).status).toBe(200);
  expect([linkOf(a)!.machine, linkOf(b)!.machine]).toEqual(["cpu", "hub"]);
});

it("knows the Mains and Ideas of a mounted registry, also of chats that have been quiet", () => {
  const agent = (id: string, more: object = {}) => ({ id, key: `codex-app:${id}`, source: "codex-app", title: `Title ${id}`, lastActivityAt: 5, app: { id, model: null }, ...more }) as unknown as AgentView;
  const kinds: Record<string, string> = { m: "main", w: "worker", s: "subagent" };
  const places = { of: (a: AgentView) => ({ kind: kinds[a.id] ?? "other" }) } as unknown as PlaceIndex;
  const agents = [agent("m"), agent("w"), agent("s"), agent("i", { ideaId: "own-idea" }), agent("g"), agent("pane", { app: undefined }), agent("far", { key: "machine:cpu:1" })];
  const own = localChats(agents, places);
  expect([...own].map(([pane, c]) => [pane, c.role, c.idea])).toEqual([["codex-app:m", "main", null], ["codex-app:w", "worker", null], ["codex-app:s", "worker", null], ["codex-app:i", null, "own-idea"], ["codex-app:g", null, null]]);

  const graph = new DatabaseSync(":memory:");
  graph.exec(`CREATE TABLE agents(id TEXT, machine TEXT, source TEXT, external_id TEXT, ended_at INTEGER);
    CREATE TABLE workstreams(main_agent_id TEXT, coordinator_id TEXT); CREATE TABLE agent_ideas(agent_id TEXT, idea_id TEXT);
    INSERT INTO agents VALUES ('1','hub','codex-app','g',NULL),('2','hub','claude-app','quiet-main',NULL),('3','hub','codex-app','quiet-idea',NULL),
      ('4','hub','codex-app','free',NULL),('5','laptop','codex-app','elsewhere',NULL),('6','hub','codex-app','quiet-coordinator',NULL);
    INSERT INTO workstreams VALUES ('2','6'),('5',NULL); INSERT INTO agent_ideas VALUES ('1','idea-g'),('3','idea-q'),('5','idea-l');`);
  const all = localChats(agents, places, graph);
  graph.close();
  expect(all.get("codex-app:g")).toMatchObject({ title: "Title g", idea: "idea-g" });
  expect(all.get("claude-app:quiet-main")).toEqual({ title: null, lastActivityAt: null, role: "main", idea: null });
  expect(all.get("codex-app:quiet-coordinator")!.role).toBe("main");
  expect(all.get("codex-app:quiet-idea")!.idea).toBe("idea-q");
  expect([all.has("codex-app:free"), all.has("codex-app:elsewhere")]).toEqual([false, false]);
});

it("keeps the later of two overlapping answers, and asks only the hub it is set up for", async () => {
  const idea = newIdea("Filters");
  await connect(idea, await hubMac(), "codex-app", "c1");
  const waiting: ((r: Response) => void)[] = [];
  const slow = new HubChatReader({ link: () => link, now: () => clock, send: (() => new Promise((resolve) => waiting.push(resolve))) as unknown as typeof fetch });
  const answer = (chats: unknown[]) => new Response(JSON.stringify({ viewer: "laptop", machines: [{ machine: "hub", enrollment: registry.hubChats.list()[0]!.enrollment, received: 1, offline: false, chats }] }));
  const [first, second] = [slow.read([]), slow.read([])];
  waiting[1]!(answer([{ provider: "codex-app", session: "c1", title: null, lastActivityAt: null, status: "recent", role: null, idea: null }]));
  await second;
  waiting[0]!(answer([]));
  await first;
  expect(slow.view(registry.hubChats.list()[0]!).state).toBe("connected");

  link = { ...link!, host: "other.tail.ts.net" };
  clock += 60_000;
  slow.poll(registry.hubChats.list(), () => {});
  expect(waiting).toHaveLength(2);
  link = { ...link, host: HOST };
  slow.poll(registry.hubChats.list(), () => {});
  expect(waiting).toHaveLength(3);
});

it("only looks when the command line asks, and leaves the connected chats in the reports", async () => {
  await connect(newIdea("Filters"), await hubMac(), "codex-app", "c1");
  await choices();
  await reader.read();
  expect(hubReports(report("codex-app", "c1")).lookup).toEqual(["codex-app:c1"]);
});

it("offers a chat only where the server would accept it", () => {
  const chat = { provider: "codex-app" as const, session: "c1", title: "Mel", lastActivityAt: null, status: "recent", role: null, idea: null };
  const machine: HubMachine = { machine: "hub", enrollment: "b".repeat(64), received: 1, offline: false, chats: [chat] };
  const held = (id: string, change: Partial<HubChatLinkView>) => [{ id, name: "Holder", hubChat: { linkId: "l", machine: "hub", enrollment: machine.enrollment, provider: "codex-app", session: "c1", title: "Mel", linkedAt: 1, state: "connected", ...change } }] as unknown as IdeaView[];
  const free = (ideas: IdeaView[], change: object = {}) => hubChatOptions({ ...machine, chats: [{ ...chat, ...change }] }, "here", ideas, 1)[0]!;
  expect(free([])).toMatchObject({ free: true, note: "Codex" });
  expect(free(held("there", {}))).toMatchObject({ free: false, note: expect.stringContaining("Connected to Holder") });
  expect(free(held("there", { state: "off" })).free).toBe(true); // the chat of another hub
  expect(free(held("here", {}))).toMatchObject({ free: false, note: expect.stringContaining("Connected here") });
  expect(free(held("here", { enrollment: "a".repeat(64) })).free).toBe(true);
  expect(free(held("here", { enrollment: "a".repeat(64) }), { role: "main" }).free).toBe(false);
});

it("backs up and verifies a registry with a connected chat", async () => {
  const idea = newIdea("Filters");
  await connect(idea, await hubMac(), "codex-app", "c1");
  const copy = join(dir, "offline.db");
  registry.getDatabase().exec(`vacuum into '${copy}'`);
  chmodSync(copy, 0o600);
  const receipt = await backupRegistry(copy, join(dir, "backup"));
  expect(verifyBackup(join(dir, "backup"), { expectedSha256: receipt.sha256 }).stateDigest).toBe(receipt.stateDigest);
  const saved = new DatabaseSync(receipt.backupFile, { readOnly: true });
  expect(saved.prepare("select idea_id, session from idea_remote_chats").all()).toEqual([{ idea_id: idea, session: "c1" }]);
  saved.close();
});

it("reads only a well-formed answer", () => {
  const chat = { provider: "codex-app", session: "c1", title: " a\n\u202eb ", lastActivityAt: 1, status: "recent", role: null, idea: null };
  const machine = { machine: "hub", enrollment: "a".repeat(64), received: 1, offline: false, chats: [chat] };
  const read = (change: object, inChat: object = {}) => parseHubChats({ viewer: "laptop", machines: [{ ...machine, chats: [{ ...chat, ...inChat }], ...change }] }, "laptop");
  expect(read({})[0]!.chats[0]!.title).toBe("a b");
  for (const change of [{ machine: "laptop" }, { machine: "HUB" }, { enrollment: "x" }, { machine: undefined }, { machine: null }, { enrollment: undefined }, { offline: "no" }, { chats: null }, { chats: [chat, chat] }]) expect(() => read(change)).toThrow();
  for (const change of [{ provider: "codex" }, { session: "../x" }, { session: undefined }, { session: null }, { session: 123 }, { role: "owner" }, { idea: "x" }]) expect(() => read({}, change)).toThrow();
  expect(() => parseHubChats({ viewer: "cpu", machines: [] }, "laptop")).toThrow();
  for (const broken of [{ viewer: "laptop", machines: [null] }, { viewer: "laptop", machines: [{ ...machine, chats: [null] }] }, null]) {
    expect(() => parseHubChats(broken, "laptop")).toThrow(/cannot read/); // the page then says that the hub is not reached
  }
});
