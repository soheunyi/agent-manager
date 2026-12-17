// Issue #74: a coordinator pane that shows Codex's read-only chat counts as stopped, the server does not
// resume a Codex coordinator whose chat another app holds, and the alert points Main to the review status.
import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import {
  applyReadOnlyCoordinators,
  codexReadOnlyIn,
  PR_REVIEW_WORKSTREAM,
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

it("pr_review.py status lists waiting heads without writing or locking the ledger", async () => {
  await promisify(execFile)("python3", [resolve("test/pr_review_status.py")], { env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" } });
});
