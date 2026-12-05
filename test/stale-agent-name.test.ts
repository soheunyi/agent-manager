import { test } from "vitest";
import assert from "node:assert/strict";
import { HerdrError } from "../server/herdr.ts";
import { nameTakenOnlyByPane, retryWorkerName } from "../server/dispatch.ts";

const taken = (panes: string[]): HerdrError =>
  new HerdrError(
    "agent_name_taken",
    `agent name wrk-x is already used; candidates: ${panes.map((p) => `terminal_id=t pane_id=${p} workspace_id=w8 status=Idle`).join(", ")}`,
  );

test("a name held only by the restarting pane counts as stale", () => {
  assert.equal(nameTakenOnlyByPane(taken(["w8:pK"]), "w8:pK"), true);
});

test("a name held by another pane is a real conflict", () => {
  assert.equal(nameTakenOnlyByPane(taken(["w8:pJ"]), "w8:pK"), false);
  assert.equal(nameTakenOnlyByPane(taken(["w8:pK", "w8:pJ"]), "w8:pK"), false);
});

test("other herdr errors and plain errors are not stale names", () => {
  assert.equal(nameTakenOnlyByPane(new HerdrError("pane_not_found", "pane_id=w8:pK"), "w8:pK"), false);
  assert.equal(nameTakenOnlyByPane(new Error("agent_name_taken pane_id=w8:pK"), "w8:pK"), false);
});

test("retry names get a numbered suffix and stay within 32 characters", () => {
  assert.equal(retryWorkerName("wrk-mindmap-view-w8pk", 1), "wrk-mindmap-view-w8pk-r1");
  const long = "wrk-abcdefghijklmnopqrst-w8pk123";
  assert.equal(long.length, 32);
  const r = retryWorkerName(long, 2);
  assert.equal(r.length, 32);
  assert.ok(r.endsWith("-r2"));
});
