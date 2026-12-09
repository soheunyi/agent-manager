import { spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { coordinatorPane, withCoordinatorPaneEnvTracking, type CoordinatorPaneOps } from "../server/coordinatorPlacement.ts";
import { closeCoordinatorProbeShell, probeCoordinatorBinary } from "../server/coordinatorShell.ts";
import { createWorkspacePane, LineSplitter } from "../server/herdr.ts";

const paneId = "w6:p1";
type Request = { id: string; method: string; params: Record<string, unknown> };
const cleanup: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const dispose of cleanup.splice(0)) await dispose();
});

type PaneState = { focused?: boolean; agent?: string } | null;

async function shellSocket(options: {
  paneStates?: PaneState[];
  programs?: string[];
  wrongMarker?: boolean;
  omitInitialTab?: boolean;
} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-sh-"));
  const socket = path.join(dir, "sock");
  const bin = path.join(dir, "shell PATH");
  fs.mkdirSync(bin);
  const calls: Request[] = [];
  let focused = false;
  let paneReads = 0;
  let processReads = 0;
  let output = "";
  const server = net.createServer((client) => {
    client.setEncoding("utf8");
    const lines = new LineSplitter();
    client.on("data", (chunk: string) => {
      for (const line of lines.push(chunk)) {
        const request = JSON.parse(line) as Request;
        calls.push(request);
        const { id, method, params } = request;
        try {
          let result: unknown;
          switch (method) {
            case "workspace.create":
              focused = params.focus === true;
              result = {
                workspace: { workspace_id: "w6" }, root_pane: { pane_id: paneId },
                ...(options.omitInitialTab ? {} : { tab: { tab_id: "w6:t1" } }),
              };
              break;
            case "tab.create":
              focused = params.focus === true;
              result = { root_pane: { pane_id: "w6:p2" }, tab: { tab_id: "w6:t2" } };
              break;
            case "pane.get": {
              const states = options.paneStates ?? [{}];
              const state = states[Math.min(paneReads++, states.length - 1)];
              result = state ? { pane: { pane_id: params.pane_id, focused, ...state } } : {};
              break;
            }
            case "pane.process_info": {
              const programs = options.programs ?? ["zsh"];
              const name = programs[Math.min(processReads++, programs.length - 1)];
              result = { process_info: { foreground_processes: [{ name }] } };
              break;
            }
            case "pane.send_input": {
              const child = spawnSync("/bin/sh", ["-c", String(params.text)], {
                env: { PATH: bin }, encoding: "utf8",
              });
              if (child.status !== 0) throw new Error(child.stderr);
              output = String(params.text) + "\n" + child.stdout;
              result = {};
              break;
            }
            case "pane.wait_for_output": {
              const match = params.match as { type: string; value: string };
              if (match.type !== "regex") throw new Error("Expected regex matching");
              const matchedLine = output.match(new RegExp(match.value.replace(/^\(\?m\)/, ""), "m"))?.[0];
              if (!matchedLine) throw new Error("No shell output matched the probe");
              result = { type: "output_matched", matched_line: options.wrongMarker ? "wrong:yes" : matchedLine };
              break;
            }
            case "tab.rename":
            case "pane.close":
              result = {};
              break;
            default:
              throw new Error(`Unexpected Herdr request ${method}`);
          }
          client.write(JSON.stringify({ id, result }) + "\n");
        } catch (err) {
          client.write(JSON.stringify({ id, error: { code: "test_shell", message: String(err) } }) + "\n");
        }
      }
    });
  });
  cleanup.push(async () => {
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socket, resolve);
  });
  return { socket, bin, calls };
}

function unusedPaneOps(): CoordinatorPaneOps {
  async function unexpected(): Promise<never> {
    throw new Error("Unexpected placement operation");
  }
  return {
    listWorkspaces: async () => [],
    listTabs: unexpected,
    listPanes: unexpected,
    getAgent: unexpected,
    foregroundPrograms: unexpected,
    createTab: unexpected,
    splitTargetPane: unexpected,
    createWorkspacePane: unexpected,
  };
}

const placement = { workspaceId: "w6", workspaceName: "Demo", cwd: "/repo", env: {}, previous: null, kind: "claude", fresh: true };

it("creates an unfocused workspace when fresh failover placement has no matching workspace", async () => {
  const h = await shellSocket();
  const pick = await coordinatorPane(withCoordinatorPaneEnvTracking({
    ...unusedPaneOps(),
    createWorkspacePane: (cwd, label, env, tab, focus) => createWorkspacePane(cwd, label, h.socket, env, tab, focus),
  }), placement);
  expect(pick).toMatchObject({ pane: paneId, reused: false });
  expect(h.calls.find(({ method }) => method === "workspace.create")?.params).toMatchObject({ focus: false });
  expect(await probeCoordinatorBinary(pick.pane, "claude", h.socket)).toBe(false);
  await closeCoordinatorProbeShell(pick.pane, h.socket);
  expect(h.calls.at(-1)).toMatchObject({ method: "pane.close", params: { pane_id: paneId } });
});

it("keeps the replacement tab unfocused when workspace creation omits the initial tab", async () => {
  const h = await shellSocket({ omitInitialTab: true });
  const pane = await createWorkspacePane("/repo", "Demo", h.socket, {}, "coordinator", false);
  expect(pane).toBe("w6:p2");
  expect(h.calls).toMatchObject([
    { method: "workspace.create", params: { focus: false } },
    { method: "tab.create", params: { workspace_id: "w6", label: "coordinator", focus: false } },
  ]);
  expect(await probeCoordinatorBinary(pane, "agy", h.socket)).toBe(false);
});

it("splits the coordinator tab even if it already has a free shell", async () => {
  const programs = vi.fn(async () => ["zsh"]);
  const split = vi.fn(async () => ({ pane_id: "w6:p3" }));
  const pick = await coordinatorPane({
    ...unusedPaneOps(),
    listWorkspaces: async () => [{ workspace_id: "w6" }],
    listTabs: async () => [{ tab_id: "w6:t1", workspace_id: "w6", label: "coordinator" }],
    listPanes: async () => [
      { pane_id: "w6:p1", tab_id: "w6:t1", agent: "codex" },
      { pane_id: "w6:p2", tab_id: "w6:t1", agent: null, cwd: "/repo" },
    ],
    foregroundPrograms: programs,
    splitTargetPane: split,
  }, placement);
  expect(pick).toMatchObject({ pane: "w6:p3", reused: false });
  expect(split).toHaveBeenCalledExactlyOnceWith("w6:p1", "/repo", {});
});

it.each(["executable", "non-executable", "directory"] as const)(
  "checks a destination PATH containing a %s through the Herdr socket protocol",
  async (kind) => {
    const h = await shellSocket();
    const program = path.join(h.bin, "agy");
    if (kind === "directory") fs.mkdirSync(program);
    else fs.writeFileSync(program, "#!/bin/sh\nexit 7\n", { mode: kind === "executable" ? 0o755 : 0o644 });
    expect(await probeCoordinatorBinary(paneId, "agy", h.socket)).toBe(kind === "executable");
    const [first, second, submit, wait] = h.calls;
    expect([first?.method, second?.method, submit?.method, wait?.method]).toEqual([
      "pane.get", "pane.process_info", "pane.send_input", "pane.wait_for_output",
    ]);
    expect(submit?.params).toMatchObject({ pane_id: paneId, keys: ["enter"] });
    expect(wait?.params).toMatchObject({ pane_id: paneId, source: "recent_unwrapped", match: { type: "regex" } });
  },
);

it("rejects a mismatched probe result", async () => {
  const h = await shellSocket({ wrongMarker: true });
  await expect(probeCoordinatorBinary(paneId, "agy", h.socket)).rejects.toThrow("could not verify the executable probe");
});

it.each([{ focused: true }, { agent: "agy" }, null])(
  "leaves a staged pane alone when its current state is %j",
  async (state) => {
    const h = await shellSocket({ paneStates: [state] });
    await closeCoordinatorProbeShell(paneId, h.socket);
    expect(h.calls.map(({ method }) => method)).toEqual(["pane.get"]);
  },
);

it("closes the probe pane once a transient prompt hook finishes", async () => {
  const h = await shellSocket({ programs: ["git", "zsh"] });
  await closeCoordinatorProbeShell(paneId, h.socket);
  expect(h.calls.map(({ method }) => method)).toEqual([
    "pane.get", "pane.process_info", "pane.get", "pane.process_info", "pane.get", "pane.close",
  ]);
});

it.each([{ focused: true }, { agent: "agy" }, null])(
  "stops cleanup polling when the pane changes to %j",
  async (state) => {
    const h = await shellSocket({ paneStates: [{}, state], programs: ["git"] });
    await closeCoordinatorProbeShell(paneId, h.socket);
    expect(h.calls.map(({ method }) => method)).toEqual(["pane.get", "pane.process_info", "pane.get"]);
  },
);

it("rechecks focus immediately before closing a shell", async () => {
  const h = await shellSocket({ paneStates: [{}, { focused: true }] });
  await closeCoordinatorProbeShell(paneId, h.socket);
  expect(h.calls.map(({ method }) => method)).toEqual(["pane.get", "pane.process_info", "pane.get"]);
});

it("reports a probe shell that stays busy past the cleanup deadline", async () => {
  const h = await shellSocket({ programs: ["vim"] });
  await expect(closeCoordinatorProbeShell(paneId, h.socket)).rejects.toThrow("did not become an unfocused idle shell");
  expect(h.calls.some(({ method }) => method === "pane.close")).toBe(false);
});
