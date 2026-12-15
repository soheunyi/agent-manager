import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { desktopCommand, desktopPeerMail, desktopReport } from "../server/hubDesktop.ts";
import { mainWorkspace, openTarget, snapshotOpenTarget } from "../server/open.ts";
import { resolveAgentRef } from "../server/actions.ts";
import { finalizeKeys, livePaneOf, locationOf } from "../server/snapshot.ts";
import { machineKey } from "../shared/machineIdentity.ts";
import type { AgentView } from "../shared/types.ts";
import { herdrView, view } from "./helpers.ts";

const io = vi.hoisted(() => ({ open: vi.fn(), send: vi.fn(async () => true), buffer: vi.fn(() => 1) }));
vi.mock("../server/open.ts", async importOriginal => ({
  ...await importOriginal<typeof import("../server/open.ts")>(), openOnMac: io.open,
}));
vi.mock("../server/codexDirect.ts", () => ({ sendCodexDirect: io.send }));
vi.mock("../server/hubMail.ts", () => ({ bufferMail: io.buffer, peerMailFile: "unused" }));

function scoped(agent: AgentView): AgentView {
  return { ...agent, id: "other", key: machineKey("hub", agent.key) };
}

it.each(["live", "stopped", "unknown session"])("keeps the %s hub pane separate from a matching local pane", state => {
  const local = herdrView("w1:p1", "codex", "same");
  const remote = scoped(herdrView("w1:p1", "codex", state === "unknown session" ? null : "same"));
  if (state === "stopped") {
    remote.status = "stopped";
    remote.stopped = { paneId: "w1:p1", agentSession: "same", stoppedAt: 10 };
    remote.projects = ["/project"];
    delete remote.herdr;
  }
  remote.location = { kind: "herdr", paneId: "w1:p1" };
  expect(locationOf(remote)).toEqual({ kind: "none" });
  expect(livePaneOf(remote)).toBeNull();
  expect(resolveAgentRef("w1:p1", [remote, local])).toBe(local);
  expect(openTarget(remote, new Map())).toBeNull();
  for (const pair of [[remote, local], [local, remote]]) {
    const { views: agents } = finalizeKeys(pair, new Map());
    const snapshot = { agents, generatedAt: 11, health: [] };
    const other = agents.find(a => a.id === "other")!;
    expect(other.key).toBe(remote.key);
    expect(other.location).toEqual({ kind: "none" });
    expect(livePaneOf(other)).toBeNull();
    expect(other.herdr).toBeUndefined();
    expect(other.projects).toEqual([]);
    if (state === "stopped") expect(other.stopped).toEqual({ paneId: null, agentSession: null, stoppedAt: 10 });
    expect(snapshotOpenTarget(other, snapshot)).toBeNull();
    const here = agents.find(a => a.id !== "other")!;
    expect(here.key).toBe("codex:same");
    expect(snapshotOpenTarget(here, snapshot)).toEqual({ kind: "herdr", paneId: "w1:p1" });
  }
});

it("does not count another machine's workspace when placing a local pane", () => {
  const local = herdrView("w2:p1", "codex");
  local.herdr!.workspaceId = "w2";
  const others = ["w1:p1", "w1:p2"].map(pane => scoped(herdrView(pane, "codex")));
  expect(mainWorkspace(others)).toBeNull();
  expect(mainWorkspace([...others, local])).toBe("w2");
});

it("checks every ancestor before opening a subagent's parent", () => {
  const parent = view({ key: "claude-app:local_a", app: { id: "local_a", model: null } });
  const child = view({ key: "claude-subagent:c", source: "claude-subagent", parentKey: parent.key });
  const mid = scoped(child);
  const leaf = { ...child, key: "claude-subagent:leaf", parentKey: mid.key };
  const remote = scoped(parent);
  const byKey = new Map([parent, mid, remote].map(a => [a.key, a]));
  expect(openTarget(child, byKey)).toMatchObject({ kind: "url" });
  expect(openTarget(mid, byKey)).toBeNull();
  expect(openTarget(leaf, byKey)).toBeNull();
  expect(openTarget({ ...child, parentKey: remote.key }, byKey)).toBeNull();
});

it("requires a native desktop observation before reporting, opening, sending or buffering", async () => {
  const id = randomUUID();
  const local = view({ key: "codex-app:" + id, source: "codex-app", kind: "codex", app: { id, model: null } });
  const remote = scoped(local);
  const report = desktopReport(local)!;
  expect(report.pane).toBe(local.key);
  expect(openTarget(local, new Map())).toEqual({ kind: "url", url: "codex://threads/" + id });
  expect(openTarget(remote, new Map())).toBeNull();
  expect(locationOf(remote)).toEqual({ kind: "none" });
  const [projected] = finalizeKeys([remote], new Map()).views;
  expect(projected!.location).toEqual({ kind: "none" });
  expect(projected!.app).toBeUndefined();
  expect(desktopReport(remote)).toBeNull();
  const command = { ...report, id: randomUUID(), action: "send" as const, text: "synthetic" };
  expect((await desktopCommand(command, [remote])).result).toBe("stale");
  const mail = { id: randomUUID(), pane: local.key, text: "fixture", sourceName: "source",
    sourceIdea: randomUUID(), noReply: true, wake: false, chain: null };
  expect((await desktopPeerMail(mail, [remote])).result).toBe("stale");
  const open = { ...report, id: randomUUID(), action: "open" as const };
  expect((await desktopCommand(open, [remote])).result).toBe("stale");
  expect(io.open).not.toHaveBeenCalled();
  expect(io.send).not.toHaveBeenCalled();
  expect(io.buffer).not.toHaveBeenCalled();
  expect((await desktopCommand(command, [remote, local])).result).toBe("submitted");
  expect(io.send).toHaveBeenCalledExactlyOnceWith(id, command.text);
  expect((await desktopCommand(open, [remote, local])).result).toBe("submitted");
  expect(io.open).toHaveBeenCalledExactlyOnceWith({ kind: "url", url: "codex://threads/" + id });
  expect((await desktopPeerMail(mail, [remote, local])).result).toBe("buffered");
  expect(io.buffer).toHaveBeenCalledExactlyOnceWith("codex", id, "peer:" + mail.id, expect.any(String), "unused");
});

it("never joins a scoped child to a local parent through a reused raw pane key", () => {
  const parent = herdrView("w1:p1", "claude", "native");
  const remote = scoped(parent);
  const child = scoped(view({
    key: "claude-subagent:x", source: "claude-subagent", parentKey: parent.key, parentSource: "claude-subagent",
  }));
  const linked = { ...child, key: machineKey("hub", "claude-subagent:y"), parentKey: remote.key };
  const result = finalizeKeys([parent, child, remote, linked], new Map()).views;
  expect(result[0]?.key).toBe("claude:native");
  expect(result[1]).toMatchObject({ parentKey: null, parentSource: null });
  expect(result[3]).toMatchObject({ parentKey: remote.key, parentSource: "claude-subagent" });
});
