import { expect, it } from "vitest";
import { authErrorOf } from "../server/usage.ts";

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
  expect(authErrorOf("claude", line)).toBe("claude: " + line);
});

it("detects an adjective-first API error in a framed JSON response", () => {
  const line = 'API Error: 401 {"message":"Invalid API key"}';
  expect(authErrorOf("claude", line)).toBe("claude: Invalid API key");
});

it.each(["in 3 days", "on Dec 12"])("recognizes an explicit renewal command after a period and newline (%s)", (when) => {
  const banner = `Your login expires ${when}.`;
  const warning = banner + "\nPlease run /login to renew.";
  expect(authErrorOf("claude", warning)).toBeNull();
  for (const instruction of ["Please run /login", "Please run /login to continue"]) {
    expect(authErrorOf("claude", banner + "\n" + instruction)).toBe("claude: " + instruction);
  }
});

it.each(["Tokens used: 500", "Invalid map key", "Your subscription expires tomorrow"])(
  "ignores a usage count, unrelated key, or future expiry: %s", (line) => {
    expect(authErrorOf("claude", line)).toBeNull();
  },
);
