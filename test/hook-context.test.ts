// Unit and hook-integration tests for turn-1 / on-change 1-line context header injection
// (server/hookContext.ts, scripts/inbox-hook.ts, plugin/hooks/inbox-hook.mjs).

import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { formatHookContextHeader, HookContextTracker } from "../server/hookContext.ts";

const dirs: string[] = [];
const servers: http.Server[] = [];

function makeHome(token: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-hook-ctx-"));
  dirs.push(dir);
  const cfg = path.join(dir, ".config", "agent-manager");
  fs.mkdirSync(cfg, { recursive: true });
  fs.writeFileSync(path.join(cfg, "token"), token, { mode: 0o600 });
  return dir;
}

async function startServer(handler: http.RequestListener): Promise<number> {
  const srv = http.createServer(handler);
  servers.push(srv);
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
  const addr = srv.address();
  if (!addr || typeof addr === "string") throw new Error("unexpected address");
  return addr.port;
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (s) =>
        new Promise<void>((resolve) => {
          s.closeAllConnections?.();
          s.close(() => resolve());
        }),
    ),
  );
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe("formatHookContextHeader", () => {
  it("formats Main and idea thread headers concisely", () => {
    expect(
      formatHookContextHeader({
        agent: { id: "a1", title: "Main", place: "main" },
        workstream: { id: "ws1", name: "Transport with Lineage Topics" },
        isMain: true,
      }),
    ).toBe('[Agent Manager] Context: workstream="Transport with Lineage Topics" place=main dispatch=unavailable (already known; skip whoami)');

    expect(
      formatHookContextHeader({
        agent: { id: "a2", title: "Usage", place: "idea" },
        workstream: { id: "ws2", name: "Agent Manager" },
        idea: { id: "f3c5271e", name: "Usage reduction" },
        isMain: false,
      }),
    ).toBe('[Agent Manager] Context: workstream="Agent Manager" idea="Usage reduction" (f3c5271e) place=idea dispatch=unavailable (already known; skip whoami)');
  });

  it("shows dispatch=unavailable when routing is unavailable and returns empty for unlinked or worker agents", () => {
    expect(
      formatHookContextHeader({
        agent: { id: "a1", place: "main" },
        workstream: { id: "ws1", name: "Solo" },
        isMain: true,
      }),
    ).toContain("dispatch=unavailable");

    expect(formatHookContextHeader({ agent: { id: "a3", place: "unlinked" }, workstream: null, isMain: false })).toBe("");
    expect(
      formatHookContextHeader({
        agent: { id: "a4", place: "worker" },
        workstream: { id: "ws1", name: "AM" },
        isMain: false,
      }),
    ).toBe("");
  });
});

describe("HookContextTracker", () => {
  it("emits once on turn 1, suppresses unchanged repeats, and re-emits once on binding change", () => {
    const tracker = new HookContextTracker();
    const initial = {
      agent: { id: "a1", place: "idea" },
      workstream: { id: "ws1", name: "Agent Manager" },
      idea: { id: "i1", name: "Usage reduction" },
      isMain: false,
    };

    const h1 = tracker.nextHeader("a1", initial);
    expect(h1).toContain("dispatch=unavailable");
    expect(tracker.nextHeader("a1", initial)).toBe("");

    // Idea name changed -> re-emits once, then quiet again.
    const moved = { ...initial, idea: {id:"i1",name:"Renamed"} };
    const h2 = tracker.nextHeader("a1", moved);
    expect(h2).toContain("Renamed");
    expect(tracker.nextHeader("a1", moved)).toBe("");

    // Losing a binding invalidates earlier context once. Re-linking emits the current context again.
    const unlinked = { agent: { id: "a1", place: "unlinked" }, workstream: null, isMain: false };
    expect(tracker.nextHeader("unseen", unlinked)).toBe("");
    expect(tracker.nextHeader("a1", unlinked)).toContain("binding=cleared");
    expect(tracker.nextHeader("a1", unlinked)).toBe("");
    expect(tracker.nextHeader("a1", moved)).toBe(h2);
  });

  it("ignores sibling routing churn for Idea and member chats while keeping Main and self updates", () => {
    const tracker = new HookContextTracker();
    const ws = { id: "ws1", name: "Agent Manager" };
    const ideaA = (sibling: { agent: string; thread: string; generation: number }, selfGen = 1, state: "active" | "draining" = "active", extra?: { idea: string; agent: string; thread: string; generation: number }) => ({
      agent: { id: "a1", place: "idea" },
      workstream: ws,
      idea: { id: "i1", name: "Summary" },
      isMain: false,
      workerRouting: {
        mode: "server" as const,
        state,
        eligibleIdeas: [
          { idea: "i1", agent: "a1", thread: "t1", generation: selfGen },
          { idea: "i2", ...sibling },
          ...(extra ? [extra] : []),
        ],
      },
    });
    const member = (sibling: { agent: string; thread: string; generation: number }) => ({
      agent: { id: "m1", place: "idea" },
      workstream: ws,
      idea: null,
      isMain: false,
      workerRouting: {
        mode: "server" as const,
        state: "active" as const,
        eligibleIdeas: [{ idea: "i2", ...sibling }],
      },
    });
    const main = (sibling: { agent: string; thread: string; generation: number }) => ({
      agent: { id: "main1", place: "main" },
      workstream: ws,
      isMain: true,
      workerRouting: {
        mode: "server" as const,
        state: "active" as const,
        eligibleIdeas: [
          { idea: "i1", agent: "a1", thread: "t1", generation: 1 },
          { idea: "i2", ...sibling },
        ],
      },
    });

    const s1 = { agent: "a2", thread: "t2", generation: 1 };
    const s2 = { agent: "a2-new", thread: "t2-new", generation: 2 };

    expect(tracker.nextHeader("a1", ideaA(s1))).toContain("eligibleIdeas=2 enrolled=yes");
    expect(tracker.nextHeader("a1", ideaA(s2))).toBe("");
    expect(tracker.nextHeader("a1", ideaA(s2, 2))).toContain("eligibleIdeas=2 enrolled=yes");
    expect(tracker.nextHeader("a1", ideaA(s2, 2, "active", { idea: "i3", agent: "a3", thread: "t3", generation: 1 }))).toContain("eligibleIdeas=3");
    expect(tracker.nextHeader("a1", ideaA(s2, 2, "draining"))).toContain("state=draining");

    expect(tracker.nextHeader("m1", member(s1))).toContain("place=member idea=none");
    expect(tracker.nextHeader("m1", member(s2))).toBe("");

    expect(tracker.nextHeader("main1", main(s1))).toContain("place=main");
    expect(tracker.nextHeader("main1", main(s2))).toContain("whoami for routing details");
    expect(tracker.nextHeader("main1", main(s2))).toBe("");
  });
});

it("tracks a move between same-named workstreams even when the header text is identical", () => {
  const tracker = new HookContextTracker();
  const first = { isMain: true, workstream: { id: "ws1", name: "Usage" } };
  const second = { ...first, workstream: { ...first.workstream, id: "ws2" } };
  expect(tracker.nextHeader("a1", first)).toContain("place=main");
  expect(tracker.nextHeader("a1", first)).toBe("");
  expect(tracker.nextHeader("a1", second)).toContain("place=main");
  expect(tracker.nextHeader("a1", second)).toBe("");
});

describe("inbox hook contextHeader delivery", () => {
  it("keeps context headers and sender text out of Antigravity system notices", async () => {
    const home = makeHome("tok-1");
    let turn = 0;
    const port = await startServer((_req, res) => {
      turn++;
      res.writeHead(200, { "Content-Type": "application/json" });
      if (turn === 1) {
        res.end(
          JSON.stringify({
            agent: "agy-app:c1",
            messages: [],
            text: "",
            contextHeader: '[Agent Manager] Context: workstream="AM" place=main coord=w8:p1 (already known; skip whoami)',
          }),
        );
      } else if (turn === 2) {
        res.end(
          JSON.stringify({
            agent: "agy-app:c1",
            messages: [{ text: "AM_RELAY_SENDER_3C99F1" }],
            text: "[Agent Manager] 1 message",
            contextHeader: '[Agent Manager] Context: workstream="AM" place=main coord=w8:p2 (already known; skip whoami)',
          }),
        );
      } else {
        res.end(JSON.stringify({ agent: "agy-app:c1", messages: [], text: "" }));
      }
    });

    const hookPath = path.resolve(process.cwd(), "plugin", "hooks", "inbox-hook.mjs");
    const runAgy = (stdin: string) =>
      new Promise<unknown>((resolve, reject) => {
        const child = execFile(
          process.execPath,
          [hookPath],
          { env: { ...process.env, HOME: home, AM_PORT: String(port) } },
          (err, stdout) => (err ? reject(err) : resolve(JSON.parse(stdout))),
        );
        child.stdin?.end(stdin);
      });

    const r1 = await runAgy(JSON.stringify({ conversationId: "c1" }));
    expect(r1).toEqual({});

    const r2 = await runAgy(JSON.stringify({ conversationId: "c1" }));
    expect(r2).toEqual({
      injectSteps: [{ systemMessage: { systemMessage: expect.stringContaining("--read c1") } }],
    });
    expect(JSON.stringify(r2)).not.toMatch(/\[Agent Manager\] Context:|coord=w8:p2|AM_RELAY_SENDER_3C99F1|\[Agent Manager\] 1 message/);

    const r3 = await runAgy(JSON.stringify({ conversationId: "c1" }));
    expect(r3).toEqual({});
  });

  it("injects contextHeader in Claude/Codex UserPromptSubmit hook (scripts/inbox-hook.ts)", async () => {
    const home = makeHome("tok-2");
    const port = await startServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          agent: "codex-app:s1",
          messages: [],
          text: "",
          contextHeader: '[Agent Manager] Context: workstream="Transport" place=main coord=w6:pE (already known; skip whoami)',
        }),
      );
    });

    const scriptPath = path.resolve(process.cwd(), "scripts", "inbox-hook.ts");
    const out = await new Promise<string>((resolve, reject) => {
      const child = execFile(
        process.execPath,
        [scriptPath, "codex"],
        { env: { ...process.env, HOME: home, AM_PORT: String(port) } },
        (err, stdout) => (err ? reject(err) : resolve(stdout)),
      );
      child.stdin?.end(JSON.stringify({ session_id: "s1" }));
    });

    expect(JSON.parse(out)).toEqual({
      hookSpecificOutput: {
        hookEventName: "UserPromptSubmit",
        additionalContext: '[Agent Manager] Context: workstream="Transport" place=main coord=w6:pE (already known; skip whoami)',
      },
    });
  });
});
