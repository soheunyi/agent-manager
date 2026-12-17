import { expect, it } from "vitest";
import { herdrView, view } from "./helpers.ts";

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
