// Production-path tests for root-origin review notice routing to verified Main,
// fixes to the recorded implementation owner, repeated wakes, and idea-origin isolation.
import { execFile } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";
import { ideaAction } from "./legacyActions.ts";
import { whoAmI, type ActionContext } from "../server/actions.ts";
import { decideDispatch, type DispatchSlot, type WorkerKind } from "../server/dispatch.ts";
import { Registry, RegistryError } from "../server/registry.ts";
import type { ProviderUsage } from "../shared/types.ts";
import { herdrView, view } from "./helpers.ts";

function usage(provider: WorkerKind, headroom: number | null): ProviderUsage {
  return { provider, headroom, windows: [], plan: null, updatedAt: 0, stale: false, note: null, authError: null };
}

const sha = (c: string) => c.repeat(40);
const free: DispatchSlot = { pane: "w1:p2", kind: "codex", state: "idle", idleSince: 0, turnEnded: true };

it("routes root-origin clean and actionable reviews to verified Main and fix owner without leaking to or from ideas", async () => {
  const folder = mkdtempSync(join(tmpdir(), "am-review-root-"));
  const registry = new Registry(":memory:");
  const coordinator = herdrView("w1:p1", "codex", "coord-session");
  const mainThread = view({ key: "codex-app:main", kind: "codex", source: "codex-app",
    app: { id: "main", model: null } });
  const unlinkedMember = view({ key: "claude-app:member", kind: "claude", source: "claude-app",
    app: { id: "member", model: null } });
  const rootWorker = herdrView("w1:p3", "codex", "root-worker-session");
  const rootReplacement = herdrView("w1:p4", "agy", "root-replacement-session");
  const ideaOwner = view({ key: "codex-app:idea-owner", kind: "codex", source: "codex-app",
    app: { id: "idea-owner", model: null } });
  const ideaWorker = herdrView("w1:p5", "claude", "idea-worker-session");
  const reviewer = herdrView("w1:p6", "claude", "review-session");

  const allAgents = [coordinator, mainThread, unlinkedMember, rootWorker, rootReplacement, ideaOwner, ideaWorker, reviewer];
  const ids = registry.reconcile(allAgents, 1, true);
  for (const a of allAgents) a.id = ids.get(a.key)!.id;

  const ws = registry.createWorkstream("Agent Manager", mainThread.id, 2);
  registry.setCoordinator(ws.id, coordinator.id);
  registry.addThread(ws.id, unlinkedMember.id, 2);
  const childIdea = registry.addIdea(ws.id, "Child Idea", "", "user", false, 2);
  registry.setAgentIdea(ideaOwner.id, childIdea.id, "user", 2);
  ideaOwner.ideaId = childIdea.id;
  registry.setAgentIdea(ideaWorker.id, childIdea.id, coordinator.id, 2);
  ideaWorker.ideaId = childIdea.id;
  registry.setAgentIdea(rootWorker.id, ws.id, coordinator.id, 2);
  rootWorker.ideaId = ws.id;
  registry.setAgentIdea(rootReplacement.id, ws.id, coordinator.id, 2);
  rootReplacement.ideaId = ws.id;
  reviewer.ideaId = ws.id;
  reviewer.ideaLabel = "review-pr-10-fixture";

  let mainId: string | null = mainThread.id;
  const workstreams = () => [{
    id: ws.id,
    name: ws.name,
    mainId,
    threadIds: [mainThread.id, unlinkedMember.id, ideaOwner.id],
    coordinatorId: coordinator.id,
  }];
  const prompt = vi.fn(async (_pane: string, _text: string) => {});
  const briefs: { text: string; label: string; author: string; idea: string }[] = [];
  const ctx: ActionContext = {
    registry,
    agents: allAgents,
    parentOf: new Map(),
    now: Date.now,
    prompt,
    liveAgentSession: async pane => ({
      "w1:p3": "root-worker-session",
      "w1:p4": "root-replacement-session",
      "w1:p5": "idea-worker-session",
    }[pane] ?? "other"),
    get workstreams() {
      return workstreams();
    },
    dispatchWorker: async ({ request: task, nodeId }) => {
      const choice = decideDispatch({
        request: task,
        slots: [free],
        usage: [usage("agy", 70), usage("claude", 50), usage("codex", 80)],
        now: Date.now(),
      });
      if (choice.action !== "fresh-session" && choice.action !== "new-slot") throw Error("expected fresh review");
      briefs.push({ text: task.brief, label: task.label, author: task.reviewAuthor!, idea: nodeId });
      return {
        decision: choice.action,
        pane: choice.action === "new-slot" ? "w1:p6" : choice.pane,
        agent: reviewer.id,
        label: task.label,
        idea: nodeId,
        kind: choice.kind,
        model: choice.model,
      };
    },
  };

  // Verify whoAmI surfaces root node for a root-assigned worker without making it Main.
  expect(whoAmI(ctx, "w1:p3")).toMatchObject({
    agent: { id: rootWorker.id, place: "worker" },
    workstream: { id: ws.id, name: "Agent Manager" },
    idea: { id: ws.id, status: "root" },
    isMain: false,
  });

  const repo = "soheunyi/agent-manager";
  const pulls = [
    { number: 10, head: { sha: sha("a") }, base: { sha: sha("0") }, user: { login: "soheunyi" }, state: "open", draft: false },
    { number: 11, head: { sha: sha("b") }, base: { sha: sha("0") }, user: { login: "soheunyi" }, state: "open", draft: false },
    { number: 12, head: { sha: sha("c") }, base: { sha: sha("0") }, user: { login: "soheunyi" }, state: "open", draft: false },
    { number: 13, head: { sha: sha("d") }, base: { sha: sha("0") }, user: { login: "soheunyi" }, state: "open", draft: false },
  ];
  const comments: { pr: number; body: string; user: { login: string }; html_url: string }[] = [];
  let nextPrNumber = 10;
  let loseNotice = false;

  const server = createServer(async (req, res) => {
    try {
      if (req.url?.startsWith("/api/act/whoami?")) {
        const agentParam = new URL(req.url, "http://127.0.0.1").searchParams.get("agent");
        res.end(JSON.stringify(whoAmI(ctx, agentParam)));
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const data = JSON.parse(Buffer.concat(chunks).toString());
      if (req.url === "/api/act/idea") {
        expect(req.headers.authorization).toBe("Bearer fixture");
        const result = await ideaAction(ctx, data);
        if (data.op === "review-delivery" && data.reviewKey.startsWith("notice-pr-11-") && loseNotice) {
          loseNotice = false;
          throw Error("lost notice response");
        }
        res.end(JSON.stringify(result));
        return;
      }
      const { args, body } = data as { args: string[]; body?: string };
      if (args.slice(0, 2).join(" ") === "pr create") {
        const pr = nextPrNumber++;
        res.end(`https://github.com/${repo}/pull/${pr}`);
        return;
      }
      const apiPath = args.find(arg => arg.startsWith("repositories/"))?.replace("repositories/1483003923", "");
      const number = Number(apiPath?.match(/\/(\d+)/)?.[1]);
      if (args.at(-1) === "user") res.end(JSON.stringify({ login: "soheunyi" }));
      else if (apiPath === "") res.end(JSON.stringify({ full_name: repo, id: 1483003923 }));
      else if (apiPath?.startsWith("/compare/")) res.end(JSON.stringify([{ filename: "plugin/skills/agent-manager/pr_review.py", status: "modified" }]));
      else if (apiPath === "/pulls?state=open&per_page=100") res.end(JSON.stringify([pulls]));
      else if (apiPath === `/pulls/${number}`) res.end(JSON.stringify(pulls.find(p => p.number === number)));
      else if (apiPath === `/issues/${number}/comments?per_page=100`) {
        res.end(JSON.stringify([comments.filter(c => c.pr === number)]));
      } else if (apiPath === `/issues/${number}/comments` && args.includes("POST")) {
        const created = {
          pr: number,
          body: JSON.parse(body!).body as string,
          user: { login: "soheunyi" },
          html_url: `https://example.test/pr/${number}/comment/${comments.length + 1}`,
        };
        comments.push(created);
        res.end(JSON.stringify(created));
      } else {
        throw Error("unexpected gh invocation " + args.join(" "));
      }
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
    const runCli = (extraEnv: Record<string, string>, ...args: string[]) =>
      promisify(execFile)("python3", [join(skill, "pr_review.py"), ...args], {
        env: {
          ...process.env,
          CODEX_THREAD_ID: "",
          HERDR_PANE_ID: "",
          CLAUDE_CODE_HOST_SESSION_ID: "",
          ANTIGRAVITY_CONVERSATION_ID: "",
          HOME: folder,
          PATH: folder + ":" + process.env.PATH,
          AM_PORT: String(port),
          ...extraEnv,
        },
      });
    const wake = (...args: string[]) => runCli({ HERDR_PANE_ID: "w1:p1" }, "wake", "--actor", "w1:p1", ...args);
    const ticket = (i: number) => briefs[i]!.text.match(/ begin ([0-9a-f]+);/)![1]!;
    const reviewFile = join(folder, "review.txt");

    // 1. Root-origin clean PR opened by rootWorker (auto-detected root + worker ID).
    await runCli({ HERDR_PANE_ID: "w1:p3" }, "open", "codex", "--", "--title", "PR 10 root clean");
    // Open PR 11 (rootWorker), PR 12 (coordinator opens with --idea root, worker resolved later), PR 13 (ideaWorker).
    await runCli({ HERDR_PANE_ID: "w1:p3" }, "open", "codex", "--", "--title", "PR 11 root actionable");
    await runCli({ HERDR_PANE_ID: "w1:p1" }, "open", "--idea", "root", "codex", "--", "--title", "PR 12 root replacement");
    await runCli({ HERDR_PANE_ID: "w1:p5" }, "open", "claude", "--", "--title", "PR 13 idea actionable");

    await wake();
    expect(briefs).toHaveLength(4);
    expect(briefs.slice(0, 3).every(b => b.idea === ws.id)).toBe(true);
    expect(briefs[3]!.idea).toBe(childIdea.id);

    // Finish PR 10 as clean.
    writeFileSync(reviewFile, "No findings\n\nTypecheck passed.");
    await runCli({}, "begin", ticket(0));
    await runCli({}, "finish", ticket(0), "--body-file", reviewFile);

    // Finish PR 11 as actionable with simulated lost HTTP response on notice delivery.
    writeFileSync(reviewFile, "Actionable findings\n\nFix bug at actions.ts:10.");
    await runCli({}, "begin", ticket(1));
    await runCli({}, "finish", ticket(1), "--body-file", reviewFile);
    loseNotice = true;
    await expect(wake()).rejects.toThrow(/HTTP Error 500/);

    // PR 10 clean notice delivered to Main; PR 11 notice was also delivered despite lost response.
    // Neither has sent a fix yet (PR 11 stopped at the 500 before pending_fix).
    expect(registry.messagesTo(mainThread.id).map(m => m.text)).toHaveLength(2);
    expect(registry.messagesTo(mainThread.id).some(m => m.text.startsWith(`[notice-pr-10-${sha("a")}-1]\n`) && m.text.includes("No findings."))).toBe(true);
    expect(prompt).not.toHaveBeenCalled();

    // Repeated wake reconciles PR 11's notice without duplicating Main's notice, and sends PR 11's fix to rootWorker.
    await wake();
    expect(registry.messagesTo(mainThread.id).filter(m => m.text.startsWith("[notice-pr-10-"))).toHaveLength(1);
    expect(registry.messagesTo(mainThread.id).filter(m => m.text.startsWith("[notice-pr-11-"))).toHaveLength(1);
    expect(registry.messagesTo(mainThread.id)[0]!.text).toContain("Actionable findings.");
    expect(prompt.mock.calls.filter(([pane]) => pane === "w1:p3")).toHaveLength(1);
    expect(prompt.mock.calls[0]![1]).toContain(`[fix-pr-11-${sha("b")}]`);

    // Another repeated wake stays completely idempotent.
    await wake();
    expect(registry.messagesTo(mainThread.id)).toHaveLength(2);
    expect(prompt.mock.calls).toHaveLength(1);

    // 2. PR 12: Main missing holds root notice and fix; once Main is verified, notice delivers and fix holds
    // until coordinator resolves rootReplacement as implementer.
    await runCli({}, "begin", ticket(2));
    await runCli({}, "finish", ticket(2), "--body-file", reviewFile);
    mainId = null;
    const heldNoMain = await wake();
    expect(heldNoMain.stderr).toContain("resolve the workstream Main thread");
    expect(registry.messagesTo(mainThread.id).filter(m => m.text.startsWith("[notice-pr-12-"))).toHaveLength(0);
    expect(prompt.mock.calls.filter(([pane]) => pane === "w1:p4")).toHaveLength(0);

    mainId = mainThread.id;
    const heldNoImplementer = await wake();
    expect(heldNoImplementer.stderr).toContain(`resolve an assigned implementation owner on ${ws.id}; fix held`);
    expect(registry.messagesTo(mainThread.id).filter(m => m.text.startsWith("[notice-pr-12-"))).toHaveLength(1);

    // Repeated wake while fix is held must NOT re-send Main's notice.
    await wake();
    expect(registry.messagesTo(mainThread.id).filter(m => m.text.startsWith("[notice-pr-12-"))).toHaveLength(1);

    // Resolving an idea-assigned worker onto root must fail; resolving rootReplacement succeeds.
    await expect(runCli({}, "resolve", "--actor", "w1:p1", "12", "--idea", "root", "--implementer", ideaWorker.id))
      .rejects.toThrow(/independent implementer/);
    await runCli({}, "resolve", "--actor", "w1:p1", "12", "--idea", "root", "--implementer", rootReplacement.id);
    await wake();
    expect(registry.messagesTo(mainThread.id).filter(m => m.text.startsWith("[notice-pr-12-"))).toHaveLength(1);
    expect(prompt.mock.calls.filter(([pane]) => pane === "w1:p4")).toHaveLength(1);
    expect(prompt.mock.calls.at(-1)![1]).toContain(`[fix-pr-12-${sha("c")}]`);

    // 3. Genuine idea-origin routing (PR 13) goes ONLY to ideaOwner + ideaWorker, never Main or root workers.
    await runCli({}, "begin", ticket(3));
    await runCli({}, "finish", ticket(3), "--body-file", reviewFile);
    await wake();
    expect(registry.messagesTo(ideaOwner.id).filter(m => m.text.startsWith(`[notice-pr-13-${sha("d")}-1]\n`))).toHaveLength(1);
    expect(prompt.mock.calls.filter(([pane]) => pane === "w1:p5")).toHaveLength(1);
    expect(prompt.mock.calls.at(-1)![1]).toContain(`[fix-pr-13-${sha("d")}]`);
    expect(registry.messagesTo(mainThread.id).some(m => m.text.includes("PR #13"))).toBe(false);
    expect(registry.messagesTo(unlinkedMember.id)).toHaveLength(0);

    // 4. Each fresh key exercises first-delivery recipient validation.
    const messagesBefore = allAgents.map(a => registry.messagesTo(a.id));
    const promptsBefore = prompt.mock.calls.length;
    await expect(ideaAction(ctx, {
      actor: coordinator.id, op: "review-delivery", idea: ws.id, agent: rootWorker.id,
      reviewKey: `notice-pr-10-${sha("a")}-2`, text: "wrong notice target",
    })).resolves.toMatchObject({ status: "held", reason: "verify the workstream Main thread" });
    await expect(ideaAction(ctx, {
      actor: coordinator.id, op: "review-delivery", idea: ws.id, agent: unlinkedMember.id,
      reviewKey: `notice-pr-10-${sha("a")}-3`, text: "unlinked member is not Main",
    })).resolves.toMatchObject({ status: "held", reason: "intended recipient has no live assignment on this idea" });
    await expect(ideaAction(ctx, {
      actor: coordinator.id, op: "review-delivery", idea: ws.id, agent: reviewer.id,
      reviewKey: `fix-pr-10-${sha("a")}`, text: "reviewer cannot receive fix",
    })).resolves.toMatchObject({ status: "held" });
    await expect(ideaAction(ctx, {
      actor: coordinator.id, op: "review-delivery", idea: childIdea.id, agent: mainThread.id,
      reviewKey: `notice-pr-13-${sha("d")}-2`, text: "Main cannot take idea-origin notice",
    })).resolves.toMatchObject({ status: "held", reason: "intended recipient has no live assignment on this idea" });

    expect(allAgents.map(a => registry.messagesTo(a.id))).toEqual(messagesBefore);
    expect(prompt).toHaveBeenCalledTimes(promptsBefore);

    // 5. settle supports untracked root-origin notice (Main) and fix (root worker), and rejects wrong recipients.
    await runCli({}, "settle", "--actor", "w1:p1", `notice-pr-10-${sha("a")}-9`, mainThread.id, "delivered");
    await expect(runCli({}, "settle", "--actor", "w1:p1", `notice-pr-10-${sha("a")}-8`, rootWorker.id, "delivered"))
      .rejects.toThrow(/resolve the intended recipient/);
    await runCli({}, "settle", "--actor", "w1:p1", `fix-pr-11-${sha("b")}`, rootWorker.id, "delivered");
  } finally {
    await new Promise<void>(r => server.close(() => r()));
    registry.close();
    rmSync(folder, { recursive: true, force: true });
  }
}, 120_000);

it("records Main as root opener and routes both notice and actionable fix to Main when Main is the implementer", async () => {
  const folder = mkdtempSync(join(tmpdir(), "am-review-main-open-"));
  const registry = new Registry(":memory:");
  const coordinator = herdrView("w1:p1", "codex", "coord-session");
  const mainThread = view({ key: "agy-app:main-conv", kind: "agy", source: "agy-app",
    app: { id: "main-conv", model: null } });
  const reviewer = herdrView("w1:p2", "claude", "review-session");
  const agents = [coordinator, mainThread, reviewer];
  const ids = registry.reconcile(agents, 1, true);
  for (const a of agents) a.id = ids.get(a.key)!.id;

  const ws = registry.createWorkstream("Agent Manager", mainThread.id, 2);
  registry.setCoordinator(ws.id, coordinator.id);
  reviewer.ideaId = ws.id;

  const briefs: { text: string; idea: string }[] = [];
  const ctx: ActionContext = {
    registry,
    agents,
    parentOf: new Map(),
    now: Date.now,
    prompt: async () => {},
    workstreams: [{
      id: ws.id, name: ws.name, mainId: mainThread.id, threadIds: [mainThread.id], coordinatorId: coordinator.id,
    }],
    dispatchWorker: async ({ request: task, nodeId }) => {
      const choice = decideDispatch({
        request: task, slots: [free], usage: [usage("claude", 60), usage("codex", 60)], now: Date.now(),
      });
      if (choice.action !== "fresh-session" && choice.action !== "new-slot") throw Error("expected fresh review");
      briefs.push({ text: task.brief, idea: nodeId });
      return {
        decision: choice.action, pane: "w1:p2", agent: reviewer.id,
        label: task.label, idea: nodeId, kind: choice.kind, model: choice.model,
      };
    },
  };

  const repo = "soheunyi/agent-manager";
  const pr = { number: 20, head: { sha: sha("e") }, base: { sha: sha("0") }, user: { login: "soheunyi" }, state: "open", draft: false };
  const comments: { body: string; user: { login: string }; html_url: string }[] = [];
  const server = createServer(async (req, res) => {
    try {
      if (req.url?.startsWith("/api/act/whoami?")) {
        const agentParam = new URL(req.url, "http://127.0.0.1").searchParams.get("agent");
        res.end(JSON.stringify(whoAmI(ctx, agentParam)));
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const data = JSON.parse(Buffer.concat(chunks).toString());
      if (req.url === "/api/act/idea") {
        res.end(JSON.stringify(await ideaAction(ctx, data)));
        return;
      }
      const { args, body } = data as { args: string[]; body?: string };
      if (args.slice(0, 2).join(" ") === "pr create") {
        res.end(`https://github.com/${repo}/pull/20`);
        return;
      }
      const apiPath = args.find(arg => arg.startsWith("repositories/"))?.replace("repositories/1483003923", "");
      if (args.at(-1) === "user") res.end(JSON.stringify({ login: "soheunyi" }));
      else if (apiPath === "") res.end(JSON.stringify({ full_name: repo, id: 1483003923 }));
      else if (apiPath?.startsWith("/compare/")) res.end(JSON.stringify([{ filename: "plugin/skills/agent-manager/pr_review.py", status: "modified" }]));
      else if (apiPath === "/pulls?state=open&per_page=100") res.end(JSON.stringify([[pr]]));
      else if (apiPath === "/pulls/20") res.end(JSON.stringify(pr));
      else if (apiPath === "/issues/20/comments?per_page=100") res.end(JSON.stringify([comments]));
      else if (apiPath === "/issues/20/comments" && args.includes("POST")) {
        const created = {
          body: JSON.parse(body!).body as string,
          user: { login: "soheunyi" },
          html_url: "https://example.test/pr/20/comment/1",
        };
        comments.push(created);
        res.end(JSON.stringify(created));
      } else {
        throw Error("unexpected gh invocation " + args.join(" "));
      }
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
    const runCli = (extraEnv: Record<string, string>, ...args: string[]) =>
      promisify(execFile)("python3", [join(skill, "pr_review.py"), ...args], {
        env: {
          ...process.env,
          CODEX_THREAD_ID: "",
          HERDR_PANE_ID: "",
          CLAUDE_CODE_HOST_SESSION_ID: "",
          ANTIGRAVITY_CONVERSATION_ID: "",
          HOME: folder,
          PATH: folder + ":" + process.env.PATH,
          AM_PORT: String(port),
          ...extraEnv,
        },
      });

    await runCli({ ANTIGRAVITY_CONVERSATION_ID: "main-conv" }, "open", "agy", "--", "--title", "PR 20 main opener");
    await runCli({}, "wake", "--actor", "w1:p1");
    expect(briefs).toHaveLength(1);
    expect(briefs[0]!.idea).toBe(ws.id);

    const reviewFile = join(folder, "review.txt");
    writeFileSync(reviewFile, "Actionable findings\n\nMain needs to push a fix.");
    const ticket = briefs[0]!.text.match(/ begin ([0-9a-f]+);/)![1]!;
    await runCli({}, "begin", ticket);
    await runCli({}, "finish", ticket, "--body-file", reviewFile);

    await runCli({}, "wake", "--actor", "w1:p1");
    await runCli({}, "wake", "--actor", "w1:p1");
    const delivered = registry.messagesTo(mainThread.id).map(m => m.text);
    expect(delivered).toHaveLength(2);
    expect(delivered.some(t => t.startsWith(`[notice-pr-20-${sha("e")}-1]\n`))).toBe(true);
    expect(delivered.some(t => t.startsWith(`[fix-pr-20-${sha("e")}]\n`))).toBe(true);
  } finally {
    await new Promise<void>(r => server.close(() => r()));
    registry.close();
    rmSync(folder, { recursive: true, force: true });
  }
}, 120_000);
