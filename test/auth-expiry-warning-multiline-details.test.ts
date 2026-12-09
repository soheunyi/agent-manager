import { expect, it } from "vitest";
import { authErrorOf, ClaudeUsageCache } from "../server/usage.ts";

const failure = "Your token has expired";

it.each(["Sign in required", "Your token is expired or invalid", "Error: credentials are invalid or revoked"])(
  "accepts a full diagnostic in usage command output: %s", (line) => {
    expect(authErrorOf("claude", line)).toBe("claude: " + line);
  },
);

it.each([
  { error: { message: failure } },
  { errors: [{ message: "network unavailable" }, { message: failure }] },
])("reads separate errors in a Claude usage response", async (fields) => {
  const cache = new ClaudeUsageCache(async () => JSON.stringify({
    type: "result", is_error: true, result: "No usage windows", trace: "Not logged in", ...fields,
  }));
  await cache.refreshIfDue(1);
  expect(cache.get(1)?.authError).toBe("claude: " + failure);
});
