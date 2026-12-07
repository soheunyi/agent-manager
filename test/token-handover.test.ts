// A tab opened from a notice link has no sessionStorage token; it borrows one from an open tab of the
// same origin over BroadcastChannel (Node provides the same API).

import { afterEach, describe, expect, it } from "vitest";
import { requestToken, shareToken } from "../web/src/token.ts";

const stops: (() => void)[] = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

describe("token handover between tabs", () => {
  it("gets the token from a tab that shares it", async () => {
    stops.push(shareToken("tab-token"));
    expect(await requestToken(1000)).toBe("tab-token");
  });

  it("returns null when no tab answers in time", async () => {
    const started = Date.now();
    expect(await requestToken(100)).toBeNull();
    expect(Date.now() - started).toBeGreaterThanOrEqual(90);
  });

  it("ignores answers that carry no token", async () => {
    const noise = new BroadcastChannel("am-token");
    noise.onmessage = () => noise.postMessage({ type: "token", token: "" });
    stops.push(() => noise.close());
    expect(await requestToken(150)).toBeNull();
  });

  it("stops answering once the sharing tab stops", async () => {
    const stop = shareToken("gone");
    stop();
    expect(await requestToken(100)).toBeNull();
  });
});
