import { expect, it } from "vitest";
import { authErrorIn } from "../server/health.ts";
import { authErrorOf, ClaudeUsageCache, isCliAuthLine } from "../server/usage.ts";

it.each(["Error: 401 Unauthorized -", "API Error: 401 Unauthorized –", "Error: 401 —"])(
  "recognizes compact, pretty and terminal-wrapped JSON after %s", (header) => {
    const payload = { error: { message: "Not logged in" } };
    const compact = header + " " + JSON.stringify(payload);
    const pretty = header + " " + JSON.stringify(payload, null, 2);
    expect(isCliAuthLine(compact)).toBe(true);
    expect(authErrorIn(compact)).toBe(compact);
    expect(authErrorIn(pretty)).toContain("Not logged in");
    expect(authErrorIn(compact.replace("logged", "log\nged"))).toContain("Not logged in");
    expect(authErrorOf("claude", pretty)).toBe("claude: Not logged in");
    expect(authErrorIn(compact.replace("401", "401 prose here"))).toBeNull();
  },
);

it("keeps both diagnostic examples fenced across an ASCII prompt with prose", () => {
  const lines = ["ready", "```", "Not logged in", "```", "> user prompt", "Hello, here is an example of an error:", "```", "Session expired"];
  expect(authErrorIn(lines.join("\n"))).toBeNull();
});

it("removes a weekday and calendar date from a renewal banner in the Claude usage-command path", async () => {
  const banner = "Your login expires on Mon, Dec 12 · run /login to renew";
  for (const [result, reason] of [[banner, null], [banner + "\nNot logged in", "claude: Not logged in"]] as const) {
    const cache = new ClaudeUsageCache(async () => JSON.stringify({ type: "result", is_error: true, result }));
    await cache.refreshIfDue(1);
    expect(cache.get(1)?.authError).toBe(reason);
  }
});

it("accepts a diagnostic reason after comma-because and rejects a prose explanation", () => {
  const line = "Not logged in, because your token has expired.";
  expect(isCliAuthLine(line)).toBe(true);
  expect(authErrorIn(line)).toBe(line);
  expect(authErrorIn("Not logged in, because this fixture checks auth parsing.")).toBeNull();
});
