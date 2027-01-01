import { expect, it } from "vitest";
import {
  DispatchCoordinator,
  DispatchError,
  DispatchQueue,
  DispatchRuntime,
  PaneRejectedError,
  createDispatchRuntime,
  decideDispatch,
  idleUnavailableReason,
  waitingMessagesReason,
} from "../server/dispatch.ts";

it("keeps server/dispatch.ts barrel re-exports wired to split modules including #125 exports", () => {
  expect(typeof decideDispatch).toBe("function");
  expect(typeof idleUnavailableReason).toBe("function");
  expect(typeof waitingMessagesReason).toBe("function");
  expect(typeof createDispatchRuntime).toBe("function");
  expect(DispatchQueue).toBeTypeOf("function");
  expect(DispatchCoordinator).toBeTypeOf("function");
  expect(DispatchRuntime).toBeTypeOf("function");

  const err = new PaneRejectedError("w1:p1", { code: "draft", detail: "unsent draft" });
  expect(err).toBeInstanceOf(DispatchError);
  expect(err.pane).toBe("w1:p1");
  expect(err.reason).toBe("draft");
  expect(err.code).toBe("worker_input_pending");
});
