import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { authErrorIn } from "../server/health.ts";
import { authErrorOf, isCliAuthLine } from "../server/usage.ts";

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
  ])("reports the diagnostic verbatim in both scanners: %s", (line) => {
    expect(isCliAuthLine(line)).toBe(true);
    expect(authErrorIn(line)).toBe(line);
    expect(authErrorOf("claude", line)).toBe(`claude: ${line}`);
  });

  it.each([
    "Error: 401 — retry later",
    "Error: 401: your token is valid",
    "Error: 401 — authentication is required in the test fixture",
    "401: token is invalid. I fixed this false positive.",
    "Your token has expired, and you are not logged in is the test fixture.",
    "Your token has expired, and the next line is an example.",
    "This is an example, and you are not logged in.",
    "Look at this example ... compound auth error.",
    'The CLI printed "401: token is invalid".',
  ])("ignores prose and unrelated status details in panes: %s", (line) => {
    expect(isCliAuthLine(line)).toBe(false);
    expect(authErrorIn(line)).toBeNull();
  });
});

describe("reviewer's wrapped auth discussion from message #1485", () => {
  const tail = readFileSync(new URL("./fixtures/auth-review-pane.txt", import.meta.url), "utf8");

  it("finds no sign-in failure in the original 40-line pane capture", () => {
    expect(authErrorIn(tail)).toBeNull();
  });

  it.each(["Authentication error", "401: token is invalid", "Your session expired, and your API key is invalid."])(
    "returns a real diagnostic next to the same capture: %s",
    (failure) => {
      expect(authErrorIn(failure + "\n" + tail)).toBe(failure);
      expect(authErrorIn(tail + "\n" + failure)).toBe(failure);
    },
  );
});
