import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { getAgent, HerdrError, waitForAgentReady, type HerdrAgent } from "../server/herdr.ts";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

function makeHerdrAgent(overrides: Partial<HerdrAgent> = {}): HerdrAgent {
  return {
    pane_id: "w8:p99",
    workspace_id: "w8",
    tab_id: "w8:t2",
    agent: "claude",
    agent_status: "idle",
    interactive_ready: true,
    launch_pending: false,
    focused: false,
    name: "coord-demo",
    ...overrides,
  };
}

async function startFakeHerdrSocket(
  handler: (req: { id: string; method: string; params: Record<string, unknown> }) => Record<string, unknown>,
): Promise<string> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-herdr-ready-"));
  const sockPath = path.join(dir, "herdr.sock");

  const server = net.createServer((conn) => {
    let buf = "";
    conn.setEncoding("utf8");
    conn.on("data", (chunk: string) => {
      buf += chunk;
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        const req = JSON.parse(line) as { id: string; method: string; params: Record<string, unknown> };
        const reply = handler(req);
        conn.write(JSON.stringify({ id: req.id, ...reply }) + "\n");
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(sockPath, () => resolve());
  });

  cleanups.push(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  return sockPath;
}

describe("server/herdr.ts waitForAgentReady and getAgent", () => {
  it("fails immediately with unexpected_agent on kind mismatch instead of polling until timeout", async () => {
    let calls = 0;
    let sleepCalls = 0;

    await expect(
      waitForAgentReady("w8:p99", {
        expectedKind: "claude",
        expectedName: "coord-demo",
        timeoutMs: 60_000,
        pollMs: 1_000,
        sleep: async () => {
          sleepCalls += 1;
        },
        getAgent: async () => {
          calls += 1;
          return makeHerdrAgent({ agent: "codex", name: "other", launch_pending: false });
        },
      }),
    ).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof HerdrError &&
        err.code === "unexpected_agent" &&
        /runs codex instead of claude/.test(err.message)
      );
    });

    expect(calls).toBe(1);
    expect(sleepCalls).toBe(0);
  });

  it("fails immediately with unexpected_agent on expectedName mismatch when not launch_pending", async () => {
    let calls = 0;

    await expect(
      waitForAgentReady("w8:p99", {
        expectedKind: "claude",
        expectedName: "coord-demo",
        timeoutMs: 60_000,
        pollMs: 500,
        getAgent: async () => {
          calls += 1;
          return makeHerdrAgent({ agent: "claude", name: "coord-wrong", launch_pending: false });
        },
      }),
    ).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof HerdrError &&
        err.code === "unexpected_agent" &&
        /runs agent "coord-wrong" instead of "coord-demo"/.test(err.message)
      );
    });

    expect(calls).toBe(1);
  });

  it("polls through null, launch_pending, and interactive_ready=false until ready, ignoring transient mismatches while launch_pending", async () => {
    let clock = 1_000;
    const sleeps: number[] = [];
    const responses: Array<HerdrAgent | null> = [
      null,
      makeHerdrAgent({ agent: "codex", name: "stale", launch_pending: true, interactive_ready: false }),
      makeHerdrAgent({ agent: "claude", name: "coord-demo", launch_pending: true, interactive_ready: true }),
      makeHerdrAgent({ agent: "claude", name: "coord-demo", launch_pending: false, interactive_ready: false }),
      makeHerdrAgent({ agent: "claude", name: "coord-demo", launch_pending: false, interactive_ready: true }),
    ];
    let idx = 0;

    const ready = await waitForAgentReady("w8:p99", {
      expectedKind: "claude",
      expectedName: "coord-demo",
      timeoutMs: 10_000,
      pollMs: 250,
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
      getAgent: async () => responses[idx++] ?? null,
    });

    expect(ready.interactive_ready).toBe(true);
    expect(ready.launch_pending).toBe(false);
    expect(ready.name).toBe("coord-demo");
    expect(idx).toBe(5);
    expect(sleeps).toEqual([250, 250, 250, 250]);
  });

  it("enforces the readiness deadline and surfaces launch_pending or no-agent state in timeout errors", async () => {
    let clock = 10_000;

    await expect(
      waitForAgentReady("w8:p99", {
        expectedKind: "agy",
        expectedName: "coord-demo",
        timeoutMs: 1_000,
        pollMs: 300,
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
        getAgent: async () =>
          makeHerdrAgent({ agent: "agy", name: "coord-demo", launch_pending: true, interactive_ready: false }),
      }),
    ).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof HerdrError &&
        err.code === "timeout" &&
        /did not become interactive_ready within 1000 ms/.test(err.message) &&
        /launch_pending=true/.test(err.message)
      );
    });
    expect(clock).toBe(11_000);

    let clock2 = 20_000;
    await expect(
      waitForAgentReady("w8:p99", {
        expectedKind: "claude",
        timeoutMs: 500,
        pollMs: 200,
        now: () => clock2,
        sleep: async (ms) => {
          clock2 += ms;
        },
        getAgent: async () => null,
      }),
    ).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof HerdrError &&
        err.code === "timeout" &&
        /no agent found/.test(err.message)
      );
    });
    expect(clock2).toBe(20_500);
  });

  it("retries transient getAgent timeout errors before deadline but rethrows non-timeout errors immediately", async () => {
    let clock = 5_000;
    let attempt = 0;

    const ready = await waitForAgentReady("w8:p99", {
      expectedKind: "claude",
      timeoutMs: 2_000,
      pollMs: 250,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
      getAgent: async () => {
        attempt += 1;
        if (attempt === 1) throw new HerdrError("timeout", "herdr agent.get timed out");
        return makeHerdrAgent({ agent: "claude", launch_pending: false, interactive_ready: true });
      },
    });
    expect(ready.pane_id).toBe("w8:p99");
    expect(attempt).toBe(2);

    await expect(
      waitForAgentReady("w8:p99", {
        expectedKind: "claude",
        timeoutMs: 2_000,
        pollMs: 250,
        getAgent: async () => {
          throw new HerdrError("socket_error", "connection refused");
        },
      }),
    ).rejects.toSatisfy((err: unknown) => err instanceof HerdrError && err.code === "socket_error");
  });

  it("handles agent_not_found -> null, launch_pending polling, and unexpected_agent over a fake local Unix socket", async () => {
    let pollsForReady = 0;
    const sockPath = await startFakeHerdrSocket((req) => {
      if (req.method !== "agent.get") {
        return { error: { code: "unknown_method", message: `unexpected method ${req.method}` } };
      }
      if (req.params.target === "missing") {
        return { error: { code: "agent_not_found", message: "not found" } };
      }
      if (req.params.target === "w1:p2") {
        pollsForReady += 1;
        if (pollsForReady === 1) {
          return { error: { code: "agent_not_found", message: "not started yet" } };
        }
        if (pollsForReady === 2) {
          return {
            result: {
              type: "agent_info",
              agent: makeHerdrAgent({
                pane_id: "w1:p2",
                agent: "agy",
                name: "coord-am",
                launch_pending: true,
                interactive_ready: false,
              }),
            },
          };
        }
        return {
          result: {
            type: "agent_info",
            agent: makeHerdrAgent({
              pane_id: "w1:p2",
              agent: "agy",
              name: "coord-am",
              launch_pending: false,
              interactive_ready: true,
            }),
          },
        };
      }
      if (req.params.target === "w1:p3") {
        return {
          result: {
            type: "agent_info",
            agent: makeHerdrAgent({
              pane_id: "w1:p3",
              agent: "codex",
              name: "other",
              launch_pending: false,
              interactive_ready: true,
            }),
          },
        };
      }
      return { error: { code: "agent_not_found", message: "unknown target" } };
    });

    // Direct getAgent maps agent_not_found JSON-RPC error to null.
    expect(await getAgent("missing", sockPath)).toBeNull();

    // Real waitForAgentReady polling over Unix socket through agent_not_found -> launch_pending -> ready.
    const agent = await waitForAgentReady("w1:p2", {
      expectedKind: "agy",
      expectedName: "coord-am",
      socketPath: sockPath,
      timeoutMs: 5_000,
      pollMs: 10,
    });
    expect(agent.pane_id).toBe("w1:p2");
    expect(agent.agent).toBe("agy");
    expect(agent.interactive_ready).toBe(true);
    expect(agent.launch_pending).toBe(false);
    expect(pollsForReady).toBe(3);

    // Real waitForAgentReady over Unix socket fails fast on unexpected_agent mismatch.
    await expect(
      waitForAgentReady("w1:p3", {
        expectedKind: "claude",
        expectedName: "coord-am",
        socketPath: sockPath,
        timeoutMs: 5_000,
        pollMs: 10,
      }),
    ).rejects.toSatisfy((err: unknown) => err instanceof HerdrError && err.code === "unexpected_agent");
  });
});
