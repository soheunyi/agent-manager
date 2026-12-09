import { expect, it } from "vitest";
import { authErrorIn } from "../server/health.ts";
import { authErrorOf } from "../server/usage.ts";

it.each([["~~~", "```md"], ["````", "```md"], ["```", "```"]])(
  "reads the failure after a quoted line and adjacent closer (%s, %s)", (first, opener) => {
    const tail = ["Session expired", first, "ready", opener, "> quote", "```", "Not logged in"].join("\n");
    expect(authErrorIn(tail)).toBe("Not logged in");
  },
);

it("does not alert on a stale diagnostic seen only under one bare-fence alignment", () => {
  const tail = ["Session expired", "```", "ready", "```", "> quote", "```", "ready"].join("\n");
  expect(authErrorIn(tail)).toBeNull();
});

it.each([
  "Your access token could not be refreshed.",
  "Your session cannot be refreshed.",
  "Error: access token cannot be renewed",
  "session revoked",
  "OAuth token revoked",
  "API key invalid",
  "Error: API key missing",
  "Invalid bearer token",
  "Invalid OAuth token",
  "Invalid API key",
  "Missing API key",
  "Expired access token",
  "Error: 401: Invalid API key",
  "Your subscription has expired.",
])("detects a standalone sign-in failure: %s", (line) => {
  expect(authErrorIn(line)).toBe(line);
  expect(authErrorOf("claude", line)).toBe("claude: " + line);
});

it("detects an adjective-first API error in a framed JSON response", () => {
  const line = 'API Error: 401 {"message":"Invalid API key"}';
  expect(authErrorIn(line)).toBe(line);
  expect(authErrorOf("claude", line)).toBe("claude: Invalid API key");
});

it.each(["in 3 days", "on Dec 12"])("recognizes an explicit renewal command after a period and newline (%s)", (when) => {
  const banner = `Your login expires ${when}.`;
  const warning = banner + "\nPlease run /login to renew.";
  expect(authErrorIn(warning)).toBeNull();
  expect(authErrorOf("claude", warning)).toBeNull();
  for (const instruction of ["Please run /login", "Please run /login to continue"]) {
    expect(authErrorIn(banner + "\n" + instruction)).toBe(instruction);
    expect(authErrorOf("claude", banner + "\n" + instruction)).toBe("claude: " + instruction);
  }
});

it.each(["Tokens used: 500", "Invalid map key", "Your subscription expires tomorrow"])(
  "ignores a usage count, unrelated key, or future expiry: %s", (line) => {
    expect(authErrorOf("claude", line)).toBeNull();
    expect(authErrorIn(line)).toBeNull();
  },
);
