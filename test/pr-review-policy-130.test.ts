// Isolated end-to-end tests for issue #130: all 5 review policy rules, combined reviews,
// round-2 P2+ stop & scope escalation, durable batch handoff, fresh coordinator rotation,
// and isolated staged skill installation.
import { execFile } from "node:child_process";
import { cpSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";
import { ensureLink, removeLink } from "../scripts/skill.ts";
import { ideaAction, sendMessage, whoAmI, type ActionContext } from "../server/actions.ts";
import { buildCoordinatorHandoff } from "../server/coordinatorRotation.ts";
import { decideDispatch, type DispatchSlot, type WorkerKind } from "../server/dispatch.ts";
import { publishFinishedReview } from "../server/prReview.ts";
import { Registry, RegistryError } from "../server/registry.ts";
import type { ProviderUsage } from "../shared/types.ts";
import { herdrView, view } from "./helpers.ts";

const run = promisify(execFile);
const sha = (c: string) => c.repeat(40);
const free: DispatchSlot = { pane: "w1:p2", kind: "codex", state: "idle", idleSince: 0, turnEnded: true };

function usage(provider: WorkerKind, headroom: number | null): ProviderUsage {
  return { provider, headroom, windows: [], plan: null, updatedAt: 0, stale: false, note: null, authError: null };
}

it("passes isolated Python policy tests for all five #130 rules", async () => {
  await run("python3", [resolve("test/pr_review_policy_130.py")], {
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
  });
});

it("persists all five rules and Main-only merge gate in coordinator.md under Antigravity's 24 KB cap", () => {
  const guidePath = resolve("plugin/skills/agent-manager/coordinator.md");
  const text = readFileSync(guidePath, "utf8");
  const bytes = Buffer.byteLength(text, "utf8");
  // Leave >1,500 bytes headroom under Antigravity's 24,000-byte limit for unrelated local additions.
  expect(bytes).toBeLessThanOrEqual(22_500);
  expect(text).toContain("Light tier");
  expect(text).toContain("light independent review");
  expect(text).toContain("Main alone merges and restarts once per batch until revoked");
  expect(text).toContain("no auto-merge");
  expect(text).toContain("One PR per problem area");
  expect(text).toContain("Two-round cap");
  expect(text).toContain("continue-round");
  expect(text).toContain("Combined reviews");
  expect(text).toContain("800");
  expect(text).toContain("pr_review.py\" batch --actor \"$ME\"");
  expect(text).toContain("pr_review.py\" group --actor \"$ME\"");
  expect(text).toContain("pr_review.py\" plan");
});

it("applies all five rules across a fresh coordinator rotation with durable retries and turn-end group publishing", async () => {
  const folder = mkdtempSync(join(tmpdir(), "am-review-130-rot-"));
  const registry = new Registry(":memory:");
  const coord1 = herdrView("w1:p1", "codex", "coord-session-1");
  const coord2 = herdrView("w1:p9", "claude", "coord-session-2");
  const mainThread = view({
    key: "codex-app:main", kind: "codex", source: "codex-app", app: { id: "main", model: null },
  });
  const owner1 = view({
    key: "codex-app:idea1", kind: "codex", source: "codex-app", app: { id: "idea1", model: null },
  });
  const owner2 = view({
    key: "codex-app:idea2", kind: "codex", source: "codex-app", app: { id: "idea2", model: null },
  });
  const worker1 = herdrView("w1:p3", "codex", "worker-1-session");
  const worker2 = herdrView("w1:p4", "codex", "worker-2-session");
  const reviewer = herdrView("w1:p5", "agy", "reviewer-session");

  const agents = [coord1, coord2, mainThread, owner1, owner2, worker1, worker2, reviewer];
  const ids = registry.reconcile(agents, 1, true);
  for (const a of agents) a.id = ids.get(a.key)!.id;

  const ws = registry.createWorkstream("Agent Manager", mainThread.id, 2);
  const idea1 = registry.addIdea(ws.id, "Docs & Config", "", "user", false, 2);
  const idea2 = registry.addIdea(ws.id, "Triage Fix", "", "user", false, 2);
  registry.setAgentIdea(owner1.id, idea1.id, "user", 2);
  owner1.ideaId = idea1.id;
  registry.setAgentIdea(worker1.id, idea1.id, coord1.id, 2);
  worker1.ideaId = idea1.id;
  registry.setAgentIdea(owner2.id, idea2.id, "user", 2);
  owner2.ideaId = idea2.id;
  registry.setAgentIdea(worker2.id, idea2.id, coord1.id, 2);
  worker2.ideaId = idea2.id;
  registry.setCoordinator(ws.id, coord1.id);

  let activeCoord = coord1;
  const prompt = vi.fn(async (_pane: string, _text: string) => {});
  const briefs: { label: string; text: string; tier?: string | null }[] = [];
  const ctx: ActionContext = {
    registry,
    agents,
    parentOf: new Map(),
    now: Date.now,
    prompt,
    liveAgentSession: async (pane) => ({
      "w1:p3": "worker-1-session",
      "w1:p4": "worker-2-session",
    }[pane] ?? "other"),
    get workstreams() {
      return [{
        id: ws.id, name: ws.name, mainId: mainThread.id,
        threadIds: [mainThread.id, owner1.id, owner2.id], coordinatorId: activeCoord.id,
      }];
    },
    dispatchWorker: async ({ request: task, nodeId }) => {
      const choice = decideDispatch({
        request: task,
        slots: [free],
        usage: [usage("agy", 80), usage("claude", 70), usage("codex", 60)],
        now: Date.now(),
      });
      if (choice.action !== "fresh-session" && choice.action !== "new-slot") throw Error("expected fresh review");
      briefs.push({ label: task.label, text: task.brief, tier: task.tier });
      return {
        decision: choice.action, pane: "w1:p5", agent: reviewer.id,
        label: task.label, idea: nodeId, kind: choice.kind, model: choice.model,
      };
    },
  };

  const repo = "soheunyi/agent-manager";
  const pulls: Record<number, {
    number: number; title: string; head: { sha: string }; base: { sha: string };
    user: { login: string }; state: string; draft: boolean; mergeable: boolean; mergeable_state: string;
  }> = {
    10: {
      number: 10, title: "Docs update", head: { sha: sha("a") }, base: { sha: sha("0") },
      user: { login: "soheunyi" }, state: "open", draft: false, mergeable: true, mergeable_state: "clean",
    },
    11: {
      number: 11, title: "Config tweak", head: { sha: sha("b") }, base: { sha: sha("0") },
      user: { login: "soheunyi" }, state: "open", draft: false, mergeable: true, mergeable_state: "clean",
    },
    12: {
      number: 12, title: "Triage logic fix", head: { sha: sha("c") }, base: { sha: sha("0") },
      user: { login: "soheunyi" }, state: "open", draft: false, mergeable: true, mergeable_state: "clean",
    },
  };
  const compares: Record<string, { filename: string; status: string; additions: number; deletions: number }[]> = {
    [sha("a")]: [{ filename: "docs/hub-plan.md", status: "added", additions: 30, deletions: 0 }],
    [sha("b")]: [{ filename: "config/worker-defaults.json", status: "modified", additions: 1, deletions: 1 }],
    [sha("c")]: [{ filename: "server/triage.ts", status: "modified", additions: 25, deletions: 5 }],
    [sha("d")]: [{ filename: "server/triage.ts", status: "modified", additions: 32, deletions: 6 }],
    [sha("e")]: [{ filename: "server/triage.ts", status: "modified", additions: 34, deletions: 6 }],
  };
  const comments: { pr: number; body: string; user: { login: string }; html_url: string }[] = [];
  let loseNextBatchSend = false;

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/api/act/whoami") {
        res.end(JSON.stringify(whoAmI(ctx, url.searchParams.get("agent"))));
        return;
      }
      if (url.pathname === "/api/act/inbox") {
        const ref = url.searchParams.get("agent");
        const target = agents.find((a) => a.id === ref || a.key === ref);
        const rows = target ? registry.inbox(target.id) : [];
        res.end(JSON.stringify({
          agent: target?.key ?? null,
          messages: rows.map((r) => ({ id: r.id, text: r.text })),
          text: rows.map((r) => r.text).join("\n"),
        }));
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const data = JSON.parse(Buffer.concat(chunks).toString());
      if (url.pathname === "/api/act/idea") {
        res.end(JSON.stringify(await ideaAction(ctx, data)));
        return;
      }
      if (url.pathname === "/api/act/send") {
        const sent = await sendMessage(ctx, data);
        if (loseNextBatchSend && String(data.text).startsWith("[batch-")) {
          loseNextBatchSend = false;
          throw Error("lost batch send response after inbox queue");
        }
        res.end(JSON.stringify(sent));
        return;
      }
      const { args, body } = data as { args: string[]; body?: string };
      if (args.slice(0, 2).join(" ") === "pr create") {
        const num = Number(args.at(-1));
        res.end(`https://github.com/${repo}/pull/${num}`);
        return;
      }
      const apiPath = args.find((arg) => arg.startsWith("repos/"))?.replace("repos/" + repo, "");
      const number = Number(apiPath?.match(/\/(\d+)/)?.[1]);
      if (args.at(-1) === "user") {
        res.end(JSON.stringify({ login: "soheunyi" }));
      } else if (apiPath?.startsWith("/compare/")) {
        const headSha = apiPath.split("...")[1]!;
        const files = compares[headSha] ?? [];
        if (args.includes("--jq")) {
          res.end(files.map((f) => f.filename).join("\n"));
        } else {
          res.end(JSON.stringify({ files }));
        }
      } else if (apiPath === "/pulls?state=open&per_page=100") {
        res.end(JSON.stringify([Object.values(pulls)]));
      } else if (apiPath === `/pulls/${number}`) {
        res.end(JSON.stringify(pulls[number]));
      } else if (apiPath === `/issues/${number}/comments?per_page=100`) {
        res.end(JSON.stringify([comments.filter((c) => c.pr === number)]));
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
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));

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
    const baseEnv = {
      ...process.env,
      CODEX_THREAD_ID: "",
      HERDR_PANE_ID: "",
      CLAUDE_CODE_HOST_SESSION_ID: "",
      ANTIGRAVITY_CONVERSATION_ID: "",
      HOME: folder,
      PATH: folder + ":" + process.env.PATH,
      AM_PORT: String(port),
    };
    const cli = (extraEnv: Record<string, string>, ...args: string[]) =>
      run("python3", [join(skill, "pr_review.py"), ...args], { env: { ...baseEnv, ...extraEnv } });

    // Coordinator #1 opens/enrolls PRs #10, #11 (light) and #12 (full).
    await cli({ HERDR_PANE_ID: "w1:p3" }, "open", "codex", "--", "--title", "10");
    await cli({ HERDR_PANE_ID: "w1:p3" }, "open", "codex", "--", "--title", "11");
    await cli({ HERDR_PANE_ID: "w1:p4" }, "open", "codex", "--", "--title", "12");

    // Coordinator #1 chooses combined review for light PRs #10 and #11, and individual review for full PR #12.
    await cli({}, "wake", "--actor", "w1:p1", "--group", "10,11");
    expect(briefs).toHaveLength(2);
    expect(briefs[0]!.label).toMatch(/^review-pr-group-/);
    expect(briefs[1]!.label).toMatch(/^review-pr-12-/);

    const groupTicket = briefs[0]!.text.match(/ begin ([0-9a-f]+);/)![1]!;
    const pr12Ticket1 = briefs[1]!.text.match(/ begin ([0-9a-f]+);/)![1]!;

    // PR #12 round 1 finishes actionable before rotation.
    const f12r1 = join(folder, "pr12-r1.txt");
    writeFileSync(f12r1, "Actionable findings\n\n- [P2] server/triage.ts:14 missing null guard.");
    await cli({}, "begin", pr12Ticket1);
    await cli({}, "finish", pr12Ticket1, "--body-file", f12r1);
    await cli({}, "wake", "--actor", "w1:p1");
    expect(prompt.mock.calls.filter(([pane]) => pane === "w1:p4")).toHaveLength(1);

    // Combined review worker starts before rotation and saves separate verdicts for #10 (clean) and #11 (actionable).
    const f10 = join(folder, "pr10.txt");
    const f11 = join(folder, "pr11.txt");
    writeFileSync(f10, "No findings\n\nDocs links verified.");
    writeFileSync(f11, "Actionable findings\n\n- [P2] config/worker-defaults.json:3 typo in model key.");
    await cli({}, "begin", groupTicket);
    await cli({ AM_REVIEW_SAVE_ONLY: "1" }, "finish", groupTicket, "--pr", "10", "--body-file", f10);
    await cli({ AM_REVIEW_SAVE_ONLY: "1" }, "finish", groupTicket, "--pr", "11", "--body-file", f11);

    // --- SIMULATE FRESH COORDINATOR ROTATION (w1:p1 -> w1:p9) ---
    const handoff = buildCoordinatorHandoff({
      workstreamName: ws.name,
      reason: "context-tokens",
      ideas: [],
      workers: [],
      recentMessages: [],
      mainId: mainThread.id,
    });
    expect(handoff).toContain("coordinator.md");
    activeCoord = coord2;
    registry.setCoordinator(ws.id, coord2.id);

    // Real server turn-end hook publishes both combined-review verdicts separately with their own SHA markers!
    vi.stubEnv("HOME", folder);
    vi.stubEnv("PATH", folder + ":" + process.env.PATH);
    try {
      await publishFinishedReview("Agent Manager", {
        kind: "finished", status: "idle", ref: "w1:p5", idea: idea1.id, label: `review-pr-group-${groupTicket}`,
      });
    } finally {
      vi.unstubAllEnvs();
    }
    expect(comments.filter((c) => c.pr === 10)).toHaveLength(1);
    expect(comments.filter((c) => c.pr === 11)).toHaveLength(1);

    // PR #12 pushes round-2 head; Fresh Coordinator #2 wakes and dispatches round-2 review,
    // while ALSO routing #10 clean notice and #11 isolated fix without holding #10!
    pulls[12]!.head.sha = sha("d");
    await cli({}, "wake", "--actor", "w1:p9");
    expect(prompt.mock.calls.filter(([pane]) => pane === "w1:p3")).toHaveLength(1);
    expect(prompt.mock.calls.at(-1)![1]).toContain(`[fix-pr-11-${sha("b")}]`);
    expect(registry.messagesTo(owner1.id).some((m) => m.text.startsWith(`[notice-pr-10-${sha("a")}-1]`))).toBe(true);
    expect(briefs).toHaveLength(3);

    // PR #12 round 2 finishes with a NEW [P2] finding -> Fresh Coordinator #2 stops fixing & escalates to Main!
    const pr12Ticket2 = briefs[2]!.text.match(/ begin ([0-9a-f]+);/)![1]!;
    const f12r2 = join(folder, "pr12-r2.txt");
    writeFileSync(f12r2, "Actionable findings\n\n- [P2] server/triage.ts:88 new ordering bug between SSE and GET.");
    await cli({}, "begin", pr12Ticket2);
    await cli({}, "finish", pr12Ticket2, "--body-file", f12r2);
    await cli({}, "wake", "--actor", "w1:p9");

    // No round-2 fix sent to w1:p4! Main received durable scope escalation!
    expect(prompt.mock.calls.filter(([pane]) => pane === "w1:p4")).toHaveLength(1);
    expect(registry.messagesTo(mainThread.id).some((m) => m.text.startsWith(`[escalate-pr-12-${sha("d")}]`))).toBe(true);

    // If round-3 head is pushed before Main resolves scope, Fresh Coordinator #2 holds dispatch!
    pulls[12]!.head.sha = sha("e");
    const heldRound3 = await cli({}, "wake", "--actor", "w1:p9");
    expect(heldRound3.stderr).toContain("held by open round-2 P2+ escalation");
    expect(briefs).toHaveLength(3);

    // Fresh Coordinator #2 runs batch handoff (only PR #10 is clean on current head); simulate lost response + safe retry!
    loseNextBatchSend = true;
    await expect(cli({}, "batch", "--actor", "w1:p9")).rejects.toThrow(/HTTP Error 500/);
    await cli({}, "batch", "--actor", "w1:p9");
    const batchMsgs = registry.messagesTo(mainThread.id).filter((m) => m.text.startsWith("[batch-"));
    expect(batchMsgs).toHaveLength(1);
    expect(batchMsgs[0]!.text).toContain("PR #10");
    expect(batchMsgs[0]!.text).toContain(sha("a"));
    expect(batchMsgs[0]!.text).toContain("Main alone merges this batch");
    expect(batchMsgs[0]!.text).not.toContain("PR #11");
    expect(batchMsgs[0]!.text).not.toContain("PR #12");
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    registry.close();
    rmSync(folder, { recursive: true, force: true });
  }
}, 120_000);

it("stages skill installation in isolation without touching real installed links", () => {
  const stage = realpathSync(mkdtempSync(join(tmpdir(), "am-skill-stage-130-")));
  try {
    const stagedRepo = join(stage, "repo");
    const stagedSkill = join(stagedRepo, "plugin", "skills", "agent-manager");
    mkdirSync(stagedSkill, { recursive: true });
    cpSync(resolve("plugin/skills/agent-manager"), stagedSkill, { recursive: true });

    const claudeLink = join(stage, "home", ".claude", "skills", "agent-manager");
    const codexLink = join(stage, "home", ".agents", "skills", "agent-manager");
    expect(ensureLink(claudeLink, stagedSkill, stagedRepo)).toBe("created");
    expect(ensureLink(codexLink, stagedSkill, stagedRepo)).toBe("created");
    expect(ensureLink(codexLink, stagedSkill, stagedRepo)).toBe("unchanged");
    expect(readFileSync(join(codexLink, "coordinator.md"), "utf8")).toContain("Two-round cap");
    expect(readFileSync(join(claudeLink, "pr_review.py"), "utf8")).toContain("batch_handoff");
    expect(removeLink(claudeLink, stagedRepo)).toBe("removed");
    expect(removeLink(codexLink, stagedRepo)).toBe("removed");
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
});
