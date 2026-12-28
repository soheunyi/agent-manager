import { describe, expect, it } from "vitest";
import { findPlace } from "../web/src/overview/conversation.ts";
import { afterLoad, type MessageLog } from "../web/src/overview/useMessages.ts";

describe("the message a conversation was left at", () => {
  const entries = [{ key: "a", at: 10 }, { key: "b", at: 20 }, { key: "c", at: 30 }];

  it("comes back to the same message, as far as it was scrolled", () => {
    expect(findPlace(entries, { entry: "b", at: 20, past: 14 })).toEqual({ index: 1, past: 14 });
  });

  it("takes the next one in time when the message is not there", () => {
    expect(findPlace(entries, { entry: "sent:1", at: 15, past: 14 })).toEqual({ index: 1, past: 0 });
    expect(findPlace(entries, { entry: "older", at: 1, past: 14 })).toEqual({ index: 0, past: 0 });
    expect(findPlace(entries, { entry: "gone", at: 40, past: 14 })).toBeNull();
  });
});

describe("whose messages are loaded", () => {
  const a: MessageLog[] = [{ to: "a", messages: [] }];
  const loaded = { logs: a, of: "a", failed: false };

  it("keeps the last messages of the same agent after a failure", () => {
    expect(afterLoad(loaded, "a", [], true)).toEqual({ logs: a, of: "a", failed: true });
  });

  it("never passes one agent's messages off as another's, but says that the load is over", () => {
    expect(afterLoad(loaded, "b", [], true)).toEqual({ logs: null, of: "b", failed: true });
  });

  it("takes what arrived", () => {
    const b: MessageLog[] = [{ to: "b", messages: [] }];
    expect(afterLoad(loaded, "b", b, false)).toEqual({ logs: b, of: "b", failed: false });
  });
});
