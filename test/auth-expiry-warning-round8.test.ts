import { describe, expect, it } from "vitest";
import { authErrorOf } from "../server/usage.ts";

describe("HTTP 401 details and compound sign-in diagnostics", () => {
  it.each([
    "Error: 401: your token is invalid",
    "Error: 401 — authentication is required",
    "HTTP 401: auth is required",
    "401 unauthorized: token is missing",
    "401: token is invalid",
    "401 – your access token has expired",
    "Your token has expired, and you are not logged in.",
    "Your session expired, and your API key is invalid.",
    "OAuth token has expired, and your credentials are invalid.",
    "Error: 401 - auth is required, and you are not signed in.",
    "Authentication error: session revoked",
  ])("reports the diagnostic verbatim in usage command output: %s", (line) => {
    expect(authErrorOf("claude", line)).toBe(`claude: ${line}`);
  });
});
