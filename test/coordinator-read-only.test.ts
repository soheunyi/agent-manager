// Issue #74: a coordinator pane that shows Codex's read-only chat counts as stopped, the server does not
// resume a Codex coordinator whose chat another app holds, and the alert points Main to the review status.
import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import {
  applyReadOnlyCoordinators,
  codexReadOnlyIn,
  coordinatorChanges,
  coordinatorReviveBlocker,
  coordinatorStoppedAlert,
  PR_REVIEW_WORKSTREAM,
  type CoordMemo,
} from "../server/health.ts";
import type { AgentView, WorkstreamView } from "../shared/types.ts";
import { herdrView } from "./helpers.ts";

const T0 = 1_800_000_000_000;
const WRITER_BANNER = "This conversation is open in another app";

function coordinator(status: AgentView["status"] = "idle"): AgentView {
  return { ...herdrView("w8:p1", "codex", "thread-1"), id: "coord", status };
}
const ws: WorkstreamView = { id: "ws", name: PR_REVIEW_WORKSTREAM, mainId: "main", threadIds: [], coordinatorId: "coord", orchestratorId: "coord" };

describe("codexReadOnlyIn", () => {
  it("finds the writer-lock banner near the bottom of the pane, inside a box border", () => {
    const pane = ["• Earlier reply", "", `│ ${WRITER_BANNER} │`, "│ Close it there and press R to continue here. │", ""].join("\n");
    expect(codexReadOnlyIn(pane)).toBe("Close it there and press R to continue here.");
  });

  it("finds the model-provider banner", () => {
    expect(codexReadOnlyIn("This chat uses openai, but Codex now uses azure, so this chat is read-only.")).toMatch(/read-only/);
  });

  it("ignores prompt lines, quotes inside a reply and banners scrolled far up", () => {
    expect(codexReadOnlyIn(`› ${WRITER_BANNER}`)).toBeNull();
    expect(codexReadOnlyIn(`• The pane said "${WRITER_BANNER}" earlier.`)).toBeNull();
    const old = [WRITER_BANNER, ...Array.from({ length: 25 }, (_, i) => `line ${i}`)].join("\n");
    expect(codexReadOnlyIn(old)).toBeNull();
  });
});

describe("applyReadOnlyCoordinators", () => {
  it("shows the coordinator as stopped only while it stays in the recorded pane", () => {
    const orch = coordinator();
    const other = { ...herdrView("w8:p2", "claude"), id: "worker" };
    const marked = applyReadOnlyCoordinators([orch, other], new Map([["coord", { pane: "w8:p1", reason: WRITER_BANNER }]]));
    expect(marked.map((a) => a.status)).toEqual(["stopped", "idle"]);
    const moved = applyReadOnlyCoordinators([orch], new Map([["coord", { pane: "w8:p9", reason: WRITER_BANNER }]]));
    expect(moved[0]).toBe(orch);
  });

  it("makes coordinatorChanges send the stopped event after the settle time", () => {
    const readOnly = new Map([["coord", { pane: "w8:p1", reason: WRITER_BANNER }]]);
    let memo = coordinatorChanges(new Map<string, CoordMemo>(), [coordinator()], [ws], T0).memo;
    memo = coordinatorChanges(memo, applyReadOnlyCoordinators([coordinator()], readOnly), [ws], T0 + 1000).memo;
    const later = coordinatorChanges(memo, applyReadOnlyCoordinators([coordinator()], readOnly), [ws], T0 + 6000);
    expect(later.events).toMatchObject([{ kind: "stopped", revive: true }]);
  });
});

describe("coordinatorReviveBlocker", () => {
  it("blocks a read-only pane and a Codex thread that another app has loaded", () => {
    expect(coordinatorReviveBlocker("codex", WRITER_BANNER, null)).toContain(WRITER_BANNER);
    expect(coordinatorReviveBlocker("codex", null, true)).toMatch(/Codex Desktop/);
  });

  it("keeps the revive when the thread is not loaded, the answer is unknown or the kind is not Codex", () => {
    expect(coordinatorReviveBlocker("codex", null, false)).toBeNull();
    expect(coordinatorReviveBlocker("codex", null, null)).toBeNull();
    expect(coordinatorReviveBlocker("claude", null, true)).toBeNull();
  });
});

describe("coordinatorStoppedAlert", () => {
  it("tells Main of the review workstream to run the read-only status command", () => {
    const text = coordinatorStoppedAlert(PR_REVIEW_WORKSTREAM, "w8:p1", "cannot be resumed");
    expect(text).toContain("(Start coordinator)");
    expect(text).toContain('/pr_review.py" status');
  });

  it("suggests Start coordinator for other workstreams without the review command", () => {
    expect(coordinatorStoppedAlert("Other", "w1:p1", "cannot be resumed")).toBe(
      "[Agent Manager] Other: the coordinator w1:p1 stopped and cannot be resumed. Tell the user to start it again on the workstream card (Start coordinator).",
    );
  });
});

it("pr_review.py status lists waiting heads without writing or locking the ledger", async () => {
  await promisify(execFile)("python3", [resolve("test/pr_review_status.py")], { env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" } });
});
