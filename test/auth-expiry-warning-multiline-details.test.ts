import { expect, it } from "vitest";
import { authErrorIn } from "../server/health.ts";
import { authErrorOf, ClaudeUsageCache, isCliAuthLine } from "../server/usage.ts";

const failure = "Your token has expired";
const payload = { request_id: "request-" + "x".repeat(64), error: { message: failure } };
const pretty = "API Error: 403 Forbidden: " + JSON.stringify(payload, null, 2);
const wrapped = "API Error: 401 " + JSON.stringify(payload).replace("request-xxx", "request-x\nxx");

it.each([pretty, wrapped, wrapped.replace("request-x\nxx", "request-x\n}\nxx")])("preserves the complete framed error in an unfenced pane run", (record) => {
  expect(authErrorIn(record)).toContain(failure);
  expect(authErrorIn(record + "\nNot logged in")).toBe("Not logged in");
  expect(authErrorIn(["```json", record, "```"].join("\n"))).toBeNull();
});

it("ignores a pretty-printed bare example and a framed renewal-only payload", () => {
  expect(authErrorIn(JSON.stringify(payload, null, 2))).toBeNull();
  const renewal = { message: "Your login expires tomorrow\nPlease run /login to renew" };
  expect(authErrorIn("Warning: " + JSON.stringify(renewal, null, 2))).toBeNull();
});

it.each(["Sign in required", "Your token is expired or invalid", "Error: credentials are invalid or revoked"])(
  "accepts a full diagnostic in both scanners: %s", (line) => {
    expect(isCliAuthLine(line)).toBe(true);
    expect(authErrorIn(line)).toBe(line);
    expect(authErrorOf("claude", line)).toBe("claude: " + line);
  },
);

it.each(["Sign in required is the test fixture.", "Your token is expired or this is what we check."])(
  "requires diagnostic wording throughout the pane line: %s", (line) => expect(authErrorIn(line)).toBeNull(),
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
