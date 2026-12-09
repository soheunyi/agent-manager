// The documented wake command runs in a new process (and reopens the same ledger) each time.
// Only the Herdr executor and gh transport are replaced. No real panes, GitHub writes or user state.
import { execFile } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";
import { ideaAction, type ActionContext } from "../server/actions.ts";
import { decideDispatch, DispatchCoordinator, type DispatchSlot, type WorkerKind } from "../server/dispatch.ts";
import { Registry, RegistryError } from "../server/registry.ts";
import type { ProviderUsage } from "../shared/types.ts";
import { herdrView, view } from "./helpers.ts";

function usage(provider: WorkerKind, headroom: number | null): ProviderUsage {
  return { provider, headroom, windows: [], plan: null, updatedAt: 0, stale: false, note: null, authError: null };
}

const free: DispatchSlot = { pane: "w1:p2", kind: "codex", state: "idle", idleSince: 0, turnEnded: true };
const request = { reviewAuthor: "codex" as const, brief: "Independent review", idea: "root", label: "review-pr-1-ticket" };

it("requires a fresh independent provider, allowing own-provider fallback only for measured exhaustion", () => {
  function pick(claude: number | null, agy: number | null, codex = 99, override: Partial<ProviderUsage> = {}) {
    return decideDispatch({ slots: [free], now: 1, request,
      usage: [{ ...usage("claude", claude), ...override }, usage("agy", agy), usage("codex", codex)] });
  }
  expect(pick(10, 9)).toMatchObject({ action: "fresh-session", kind: "claude" });
  expect(pick(5, 50)).toMatchObject({ action: "fresh-session", kind: "agy" });
  expect(pick(9, 0)).toMatchObject({ action: "fresh-session", kind: "codex" });
  expect(() => pick(9, 0, 9)).toThrow(/deferred/);
  expect(() => pick(null, 0)).toThrow(/deferred/);
  expect(() => pick(5, 0, 99, { authError: "sign in" })).toThrow(/deferred/);
  expect(() => pick(80, 0, 99, { authError: "sign in" })).toThrow(/deferred/);
  expect(() => pick(3, 0, 99, { stale: true })).toThrow(/deferred/);
});

it.each([0, 3, 5])("fills the sixth worker slot with a review alongside %i implementers", async (implementers) => {
  const splitWorkerPane = vi.fn(async () => "w1:p7");
  const d = new DispatchCoordinator({ splitWorkerPane, startInPane: async () => {}, prompt: async () => {}, assign: async () => {} });
  const dispatch = (slots: DispatchSlot[]) => d.dispatch({
    workstreamId: "W", now: 1, slots, usage: [usage("claude", 50)], request: { ...request, reviewImplementer: "implementer" },
  });
  const choice = decideDispatch({ now: 1, request: { ...request, reviewImplementer: "implementer" },
    slots: [{ ...free, agentId: "implementer" }, { ...free, pane: "w1:p3", agentId: "independent" }],
    usage: [usage("claude", 50)] });
  expect(choice).toMatchObject({ action: "fresh-session", pane: "w1:p3", kind: "claude" });
  const busy = Array.from({ length: 5 }, (_, i) => ({
    ...free, pane: "p" + i, state: "working", lastTask: { label: i < implementers ? "implementation" : "review-pr-" + i },
  }));
  // An idle implementer is ineligible for their own review but still counts toward capacity.
  await expect(dispatch([...busy, { ...free, agentId: "implementer" }])).rejects.toThrow(/waiting for worker capacity/);
  await expect(dispatch(busy)).resolves.toMatchObject({ decision: { action: "new-slot" } });
  // A caller with the old snapshot must still see the sixth worker's reservation.
  await expect(dispatch(busy)).rejects.toThrow(/waiting for worker capacity/);
  expect(splitWorkerPane).toHaveBeenCalledTimes(1);
  expect(d.queue.size("W")).toBe(0);
});

it("reconciles pending, ineligible and legacy ledger entries across wakes", async () => {
  await promisify(execFile)("python3", [resolve("test/pr_review_ledger.py")], { env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" } });
});

it("runs the skill wake through health, dispatch and public comment reconciliation", async () => {
  const folder = mkdtempSync(join(tmpdir(), "am-review-"));
  const registry = new Registry(":memory:");
  const agent = herdrView("w1:p1", "codex", "s1");
  agent.id = registry.reconcile([agent], 1, true).get(agent.key)!.id;
  const ws = registry.createWorkstream("Agent Manager");
  const origin = registry.addIdea(ws.id, "Origin", "", "user", false);
  const other = registry.addIdea(ws.id, "Other", "", "user", false);
  const owner = view({ key: "codex-app:owner", kind: "codex", source: "codex-app",
    app: { id: "owner", model: null }, ideaId: origin.id });
  const implementer = herdrView("w1:p3", "codex", "original-session");
  const replacement = herdrView("w1:p4", "agy", "replacement-session");
  const reviewer = herdrView("w1:p5", "claude", "review-session");
  implementer.ideaId = replacement.ideaId = reviewer.ideaId = origin.id;
  reviewer.ideaLabel = "review-pr-1-fixture";
  const agents = [agent, owner, implementer, replacement, reviewer];
  const ids = registry.reconcile(agents, 2, true);
  for (const a of agents) a.id = ids.get(a.key)!.id;
  const prompt = vi.fn(async (_pane: string, _text: string) => {});
  let queuedLabel = "";
  const liveSession = "original-session";
  registry.setCoordinator(ws.id, agent.id);
  const briefs: { text: string; label: string; author: string }[] = [];
  const ctx: ActionContext = {
    registry, agents, parentOf: new Map(), now: Date.now, prompt,
    liveAgentSession: async pane => pane === "w1:p3" ? liveSession : "replacement-session",
    queuedReviewWork: () => queuedLabel ? [{ label: queuedLabel, brief: "fix", at: Date.now() }] : [],
    workstreams: [{ id: ws.id, name: ws.name, mainId: null, threadIds: [owner.id], coordinatorId: agent.id }],
    dispatchWorker: async ({ request: task, nodeId }) => {
      const choice = decideDispatch({ request: task, slots: [free], usage: [usage("agy", 66), usage("claude", 40)], now: Date.now() });
      expect(task.tier).toBe("heavy");
      if (choice.action !== "fresh-session") throw Error("expected fresh review");
      briefs.push({ text: task.brief, label: task.label, author: task.reviewAuthor! });
      return { decision: choice.action, pane: choice.pane, agent: reviewer.id, label: task.label, idea: nodeId, kind: choice.kind, model: choice.model };
    },
  };
  const repo = "soheunyi/agent-manager";
  const sha = (c: string) => c.repeat(40);
  const pulls = [1, 2, 3, 4].map(number => ({ number, head: { sha: sha("a") }, base: { sha: sha("b") },
    user: { login: number === 4 ? "guest" : "soheunyi" }, state: "open", draft: number === 2 || number === 3 }));
  const comments: { pr: number; body: string; user: { login: string }; html_url?: string }[] = [
    { pr: 1, body: `<!-- am-review sha=${sha("a")} -->`, user: { login: "guest" } },
  ];
  let login = "soheunyi", losePost = false, rejectPost = false, loseDispatch = false;
  let scans = 0, loseNotice = true;
  let opener = true;
  const server = createServer(async (req, res) => {
    try {
      if (req.url?.startsWith("/api/act/whoami?")) {
        res.end(JSON.stringify({ agent: { id: implementer.id, place: "worker" },
          workstream: { name: "Agent Manager" }, idea: opener ? { id: origin.id } : null }));
        return;
      }
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const data = JSON.parse(Buffer.concat(chunks).toString());
      if (req.url === "/api/act/idea") {
        expect(req.headers.authorization).toBe("Bearer fixture");
        const result = await ideaAction(ctx, data);
        if (data.op === "review-delivery" && data.reviewKey.startsWith("notice") && loseNotice) {
          loseNotice = false; throw Error("lost notice response");
        }
        if (data.op === "dispatch" && loseDispatch) { loseDispatch = false; throw Error("lost dispatch response"); }
        res.end(JSON.stringify(result));
        return;
      }
      const { args, body } = data as { args: string[]; body?: string };
      if (args.slice(0, 2).join(" ") === "pr create") {
        expect(args).toContain("github.com/" + repo);
        res.end("https://github.com/" + repo + "/pull/1");
        return;
      }
      expect(args.slice(0, 3)).toEqual(["api", "--hostname", "github.com"]);
      const apiPath = args.find(arg => arg.startsWith("repos/"))?.replace("repos/" + repo, "");
      const number = Number(apiPath?.match(/\/(\d+)/)?.[1]);
      if (args.at(-1) === "user") res.end(JSON.stringify({ login }));
      else if (apiPath?.startsWith("/compare/")) {
        expect(apiPath).toMatch(/^\/compare\/[a-f0-9]{40}\.\.\.[a-f0-9]{40}$/);
        res.end("server/registry.ts");
      } else if (apiPath === "/pulls?state=open&per_page=100") {
        expect(args).toEqual(expect.arrayContaining(["--paginate", "--slurp"]));
        scans++;
        res.end(JSON.stringify([pulls.slice(0, 1), pulls.slice(1)]));
      } else if (apiPath === "/pulls/" + number) res.end(JSON.stringify(number === 5 ? { user: null } : pulls[number - 1]));
      else if (apiPath === `/issues/${number}/comments?per_page=100`) {
        expect(args).toEqual(expect.arrayContaining(["--paginate", "--slurp"]));
        res.end(JSON.stringify([[], comments.filter(c => c.pr === number)]));
      } else if (apiPath === `/issues/${number}/comments` && args.includes("POST")) {
        expect(args.slice(-2)).toEqual(["--input", "-"]);
        if (rejectPost) { rejectPost = false; throw Error("POST interrupted before delivery"); }
        comments.push({ pr: number, body: JSON.parse(body!).body, user: { login }, html_url: "https://example.test/comment/" + (comments.length + 1) });
        if (losePost) { losePost = false; throw Error("lost comment response"); }
        res.end(JSON.stringify({ ...comments.at(-1), html_url: "https://example.test/comment/" + comments.length }));
      } else throw Error("unexpected gh invocation " + args);
    } catch (e) {
      res.writeHead(e instanceof RegistryError ? e.status : 500);
      res.end(JSON.stringify({ error: String(e) }));
    }
  });
  await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
  try {
    const port = (server.address() as AddressInfo).port;
    mkdirSync(join(folder, ".config/agent-manager"), { recursive: true });
    writeFileSync(join(folder, ".config/agent-manager/token"), "fixture");
    writeFileSync(join(folder, "gh"), `#!${process.execPath}
const {readFileSync} = require("node:fs");
(async () => {
  const args = process.argv.slice(2);
  const body = args.includes("--input") ? readFileSync(0, "utf8") : undefined;
  const r = await fetch("http://127.0.0.1:${port}/gh", {method:"POST", body:JSON.stringify({args, body})});
  if (!r.ok) throw Error(await r.text());
  console.log(await r.text());
})().catch(e => { console.error(e); process.exitCode=1; });
`, { mode: 0o700 });
    const skill = resolve("plugin/skills/agent-manager");
    const cli = (...args: string[]) => promisify(execFile)("python3", [join(skill, "pr_review.py"), ...args], {
      env: { ...process.env, CODEX_THREAD_ID: "fixture", HOME: folder,
        HTTP_PROXY: "http://localhost:1", http_proxy: "http://localhost:1", NO_PROXY: "", no_proxy: "", PATH: folder + ":" + process.env.PATH, AM_PORT: String(port) },
    });
    const wake = (...args: string[]) => cli("wake", "--actor", "w1:p1", ...args);
    const ticket = (i: number) => briefs[i]!.text.match(/ begin ([0-9a-f]+);/)![1]!;
    const body = join(folder, "review.txt");
    writeFileSync(body, "Actionable findings\n\nBlocking finding at parser.ts:8. Targeted tests passed.");
    const finish = (i: number) => cli("finish", ticket(i), "--body-file", body);
    expect(readFileSync(join(skill, "coordinator.md"), "utf8")).toContain('pr_review.py" wake --actor "$ME"');
    await cli("open", "codex", "--", "--title", "fixture");
    opener = false;
    await expect(cli("attest", "claude", "5")).rejects.toThrow(/PR is not owned by soheunyi/);
    await cli("attest", "claude", "3"); // agent opened a draft
    await Promise.all([wake(), wake()]);
    expect(scans).toBe(2);
    expect(briefs.map(b => b.author)).toEqual(["codex"]);
    await cli("begin", ticket(0));
    await expect(cli("begin", ticket(0))).rejects.toThrow(/already used/);
    await wake("--request", "2");
    expect(briefs.map(b => b.author)).toEqual(["codex", "human"]);
    pulls[0]!.head.sha = sha("c");
    pulls[1]!.draft = true;
    loseDispatch = true;
    await expect(wake()).rejects.toThrow(/dispatch unconfirmed/);
    expect(briefs).toHaveLength(3);
    login = "guest";
    await expect(finish(0)).rejects.toThrow(/signed in/);
    login = "soheunyi";
    losePost = true;
    await expect(finish(0)).rejects.toThrow();
    await cli("begin", ticket(1));
    await finish(1);
    // Notice delivery succeeded but its HTTP response was lost; the next wake reconciles it.
    await expect(wake()).rejects.toThrow(/HTTP Error 500/);
    await wake();
    expect(briefs).toHaveLength(3);
    expect(briefs[2]!.text).toContain(sha("c"));
    expect(registry.inbox(owner.id)).toHaveLength(1); // durable even after lost HTTP response
    registry.markRead(registry.inbox(owner.id).map(m => m.id), Date.now());
    expect(prompt.mock.calls.filter(([pane]) => pane === "w1:p3")).toHaveLength(1);
    await cli("begin", ticket(2));
    await Promise.all([finish(2), finish(2), wake()]);
    await wake();
    expect(briefs).toHaveLength(3);
    const publicReviews = comments.filter(c => c.user.login === "soheunyi");
    expect(publicReviews.map(c => [c.pr, c.body.trim().split("\n").at(-1)])).toEqual([
      [1, `<!-- am-review sha=${sha("a")} -->`], [2, `<!-- am-review sha=${sha("a")} -->`],
      [1, `<!-- am-review sha=${sha("c")} -->`],
    ]);
    expect(publicReviews[0]!.body).toContain("The PR moved to");
    expect(publicReviews.every(c => c.body.includes("Blocking finding at parser.ts:8"))).toBe(true);
    pulls[2]!.draft = false;
    comments.push({ pr: 3, html_url: "https://example.test/prior", body: `<!-- am-review sha=${sha("a")} -->\nPrior review`, user: { login } });
    await wake();
    expect(briefs).toHaveLength(3);

    // New head, worker died before finishing. An explicitly recovered claim fences the old ticket.
    pulls[2]!.head.sha = sha("e");
    await wake();
    await cli("begin", ticket(3));
    await cli("recover", "3", sha("e"));
    await expect(finish(3)).rejects.toThrow(/expired/);
    await wake();
    expect(briefs[4]!.author).toBe("claude");
    await cli("begin", ticket(4));
    rejectPost = true;
    await expect(finish(4)).rejects.toThrow();
    await expect(finish(4)).rejects.toThrow(/delivery unconfirmed/);
    expect((await wake()).stderr).toContain("delivery unconfirmed");
    expect(comments.filter(c => c.pr === 3)).toHaveLength(1);
    await cli("recover", "3", sha("e"));
    await wake();
    expect(briefs).toHaveLength(5);
    expect(comments.filter(c => c.pr === 3)).toHaveLength(2);
    expect(registry.messagesTo(owner.id).filter(m => m.text.startsWith("[notice-pr-1-"))).toHaveLength(2);
    expect(registry.messagesTo(owner.id)[0]!.text).toContain(sha("c"));
    expect(registry.messagesTo(owner.id)[0]!.text).toContain("Blocking finding");
    expect(registry.messagesTo(owner.id)[0]!.text).toContain("https://example.test/comment/");
    expect(registry.messagesTo(owner.id).every(m => !m.text.startsWith("[notice-pr-2"))).toBe(true);
    await expect(cli("resolve", "--actor", "w1:p1", "1", "--idea", other.id)).rejects.toThrow(/conflicts/);
    const assign = (pr: string, id: string) => cli("resolve", "--actor", "w1:p1", pr, "--idea", origin.id, "--implementer", id);
    await expect(assign("2", reviewer.id)).rejects.toThrow(/independent implementer/);
    await expect(assign("1", replacement.id)).rejects.toThrow(/still assigned/);
    await assign("2", replacement.id);
    queuedLabel = `fix-pr-2-${sha("a")}`;
    await wake();
    expect(prompt.mock.calls.filter(([pane]) => pane === "w1:p4")).toHaveLength(0);
    registry.markDispatched(replacement.id, ws.id, queuedLabel, "address review", Date.now());
    queuedLabel = "";
    await wake();
    expect(prompt.mock.calls.filter(([pane]) => pane === "w1:p4")).toHaveLength(0);
    // The manual PR remains enrolled on later draft pushes; a fix author's provider is known.
    pulls[1]!.head.sha = sha("d");
    await wake();
    expect(briefs[5]!.author).toBe("agy");
    writeFileSync(body, "No findings.\n\nTypecheck passed.");
    await cli("begin", ticket(5));
    await finish(5);
    await wake();
    expect(registry.messagesTo(owner.id)[0]!.text).toContain("No findings");
    expect(prompt.mock.calls.filter(([pane]) => pane === "w1:p4")).toHaveLength(0);
    // A legacy marker can be classified and adopted after missing ownership is resolved.
    implementer.ideaId = other.id;
    await assign("1", replacement.id);
    await assign("3", replacement.id);
    await cli("classify", "3", sha("a"), "clean");
    const lookup = ctx.liveAgentSession;
    ctx.liveAgentSession = async () => { throw Error("herdr session lookup unavailable"); };
    expect((await wake()).stderr).toContain("worker session changed or cannot be verified");
    expect(prompt.mock.calls.filter(([pane]) => pane === "w1:p4")).toHaveLength(0);
    ctx.liveAgentSession = lookup;
    await wake();
    expect(registry.messagesTo(owner.id).some(m => m.text.includes("https://example.test/prior"))).toBe(true);
    expect(prompt.mock.calls.filter(([pane]) => pane === "w1:p4")).toHaveLength(1);
    const url = "https://example.test/prior";
    const key = `fix-pr-3-${sha("a")}`;
    const probe = (extra = {}) => ideaAction(ctx, { actor: agent.id, op: "review-delivery", idea: origin.id,
      agent: replacement.id, reviewKey: key, reviewUrl: url, text: "Fix the public findings", ...extra });
    registry.logMessage({ to_agent_id: replacement.id, from_agent_id: agent.id, via: "am", sent_at: 101,
      outcome: "submitted", text: "Already fixing " + url, error: null });
    expect(await probe()).toMatchObject({ status: "pending" });
    ctx.liveAgentSession = async () => "same-kind-different-session";
    expect(await probe({ reconciledThrough: 101 })).toMatchObject({ status: "held" });
    expect(prompt.mock.calls.filter(([pane]) => pane === "w1:p4")).toHaveLength(1);
    await expect(wake("--request", "4")).rejects.toThrow(/owned by soheunyi/);
  } finally {
    await new Promise<void>(r => server.close(() => r()));
    registry.close();
    rmSync(folder, { recursive: true, force: true });
  }
}, 120_000);
