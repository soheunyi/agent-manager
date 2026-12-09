import { expect, it } from "vitest";
import { authErrorOf, ClaudeUsageCache } from "../server/usage.ts";

it.each(["Error: 401 Unauthorized -", "API Error: 401 Unauthorized –", "Error: 401 —"])(
  "recognizes pretty-printed JSON after %s", (header) => {
    const payload = { error: { message: "Not logged in" } };
    const pretty = header + " " + JSON.stringify(payload, null, 2);
    expect(authErrorOf("claude", pretty)).toBe("claude: Not logged in");
  },
);
it("removes a weekday and calendar date from a renewal banner in the Claude usage-command path", async () => {
  const banner = "Your login expires on Mon, Dec 12 · run /login to renew";
  for (const [result, reason] of [[banner, null], [banner + "\nNot logged in", "claude: Not logged in"]] as const) {
    const cache = new ClaudeUsageCache(async () => JSON.stringify({ type: "result", is_error: true, result }));
    await cache.refreshIfDue(1);
    expect(cache.get(1)?.authError).toBe(reason);
  }
});
