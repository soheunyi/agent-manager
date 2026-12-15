import { expect, it } from "vitest";
import { herdrView, view } from "./helpers.ts";
import { localPredecessor, verifiedLocalLaunch } from "../server/localCoordinator.ts";
import { localWorkstreamProject, localProject } from "../server/localProject.ts";
import { mainWorkspace } from "../server/open.ts";
import { livePaneOf } from "../server/snapshot.ts";

const native = { ...herdrView("w1:p1", "codex", "local"), id: "old", projects: ["/local"] };
const remote = { ...native, key: "machine:hub:codex:local", id: "remote", projects: ["/other"] };

it("ignores machine-scoped paths and workspace IDs even on unfiltered views", () => {
  expect(localProject(remote)).toBeNull();
  expect(mainWorkspace([remote])).toBeNull();
  expect(localWorkstreamProject(remote, [remote])).toBeNull();
  expect(localWorkstreamProject(remote, [remote, native])).toBe("/local");
  expect(localWorkstreamProject(native, [remote])).toBe("/local");
  expect(localWorkstreamProject(null, [view({ key: "a", projects: ["relative"] }),
    view({ key: "b", projects: ["/bad\0"] }), remote])).toBeNull();
});

it("never infers release from a missing local pane, missing seat or conflicting view", () => {
  expect(livePaneOf(remote)).toBeNull();
  for (const status of ["idle","unknown","stopped"] as const) {
    expect(() => localPredecessor(remote.id, remote.id, [{ ...remote, status }])).toThrow(/verify and release/);
  }
  expect(() => localPredecessor(native.id, native.id, [])).toThrow(/verify and release/);
  expect(() => localPredecessor(native.id, native.id, [native, { ...remote, id: native.id }])).toThrow();
  expect(() => localPredecessor(null, remote.id, [])).toThrow(/changed/);
  expect(() => localPredecessor(null, undefined, [])).toThrow(/changed/);
});

it("keeps the existing checks for live, read-only, stopped and unassigned local seats", () => {
  expect(localPredecessor(null, null, [remote])).toBeUndefined();
  expect(() => localPredecessor(native.id, native.id, [native])).toThrow(/already has/);
  const stopped = { ...native, status: "stopped" as const };
  expect(localPredecessor(native.id, native.id, [stopped])).toBe(stopped);
  const desktop = view({ id: "desk", key: "codex-app:session" });
  expect(localPredecessor(desktop.id, desktop.id, [desktop])).toBe(desktop);
});

it("matches exactly one local launch before a binding or prompt", () => {
  const candidate = { ...native, herdr: { ...native.herdr!, name: "coord" } };
  const collision = { ...remote, herdr: candidate.herdr };
  const find = (agents: typeof native[]) => verifiedLocalLaunch(agents, "w1:p1", "codex", "coord");
  expect(find([collision])).toBeUndefined();
  expect(find([candidate, collision])).toBe(candidate);
  expect(find([native])).toBeUndefined();
  expect(find([candidate, native])).toBeUndefined();
  expect(find([{ ...candidate, id: "" }])).toBeUndefined();
  expect(find([{ ...candidate, status: "stopped" }])).toBeUndefined();
});
