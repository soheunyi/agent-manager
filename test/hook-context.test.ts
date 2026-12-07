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
        coordinator: { pane: "w6:pE" },
      }),
    ).toBe('[Agent Manager] Context: workstream="Transport with Lineage Topics" place=main coord=w6:pE (already known; skip whoami)');

    expect(
      formatHookContextHeader({
        agent: { id: "a2", title: "Usage", place: "idea" },
        workstream: { id: "ws2", name: "Agent Manager" },
        idea: { id: "f3c5271e", name: "Usage reduction" },
        isMain: false,
        coordinator: { pane: "w8:p1" },
      }),
    ).toBe('[Agent Manager] Context: workstream="Agent Manager" idea="Usage reduction" (f3c5271e) place=idea coord=w8:p1 (already known; skip whoami)');
  });

  it("shows coord=none when no coordinator is running and returns empty for unlinked or worker agents", () => {
    expect(
      formatHookContextHeader({
        agent: { id: "a1", place: "main" },
        workstream: { id: "ws1", name: "Solo" },
        isMain: true,
        coordinator: null,
      }),
    ).toContain("coord=none");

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
      coordinator: { pane: "w8:p1" },
    };

    const h1 = tracker.nextHeader("a1", initial);
    expect(h1).toContain("coord=w8:p1");
    expect(tracker.nextHeader("a1", initial)).toBe("");

    // Coordinator moved to a new pane -> re-emits once, then quiet again.
    const moved = { ...initial, coordinator: { pane: "w8:p9" } };
    const h2 = tracker.nextHeader("a1", moved);
    expect(h2).toContain("coord=w8:p9");
    expect(tracker.nextHeader("a1", moved)).toBe("");

    // Losing a binding invalidates earlier context once. Re-linking emits the current context again.
    const unlinked = { agent: { id: "a1", place: "unlinked" }, workstream: null, isMain: false };
    expect(tracker.nextHeader("unseen", unlinked)).toBe("");
    expect(tracker.nextHeader("a1", unlinked)).toContain("binding=cleared");
    expect(tracker.nextHeader("a1", unlinked)).toBe("");
    expect(tracker.nextHeader("a1", moved)).toBe(h2);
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
  it("injects contextHeader alone or combined with inbox text in Antigravity hook", async () => {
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
            messages: [],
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
    expect(r1).toEqual({
      injectSteps: [{ userMessage: '[Agent Manager] Context: workstream="AM" place=main coord=w8:p1 (already known; skip whoami)' }],
    });

    const r2 = await runAgy(JSON.stringify({ conversationId: "c1" }));
    expect(r2).toEqual({
      injectSteps: [{ userMessage: '[Agent Manager] Context: workstream="AM" place=main coord=w8:p2 (already known; skip whoami)\n\n[Agent Manager] 1 message' }],
    });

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
