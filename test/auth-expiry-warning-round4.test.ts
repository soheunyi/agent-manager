import { describe, expect, it } from "vitest";
import { authErrorOf, isAuthErrorLine, isExpiryWarning } from "../server/usage.ts";

describe("PR #79 round 4 regressions", () => {
  describe("detect Codex refresh-token failure and multi-sentence CLI auth errors", () => {
    it("detects the Codex refresh-token failure in provider output, including an 80-column wrap", () => {
      const codexMsg =
        "Your access token could not be refreshed because your refresh token was already used. Please log out and sign in again.";
      expect(authErrorOf("codex", codexMsg)).toBe(`codex: ${codexMsg}`);

      const wrappedCodex = [
        "Your access token could not be refreshed because your refresh token was already",
        "used. Please log out and sign in again.",
      ].join("\n");
      expect(authErrorOf("codex", wrappedCodex)).toBe("codex: used. Please log out and sign in again.");
    });

    it("detects other multi-sentence CLI auth errors and auth-labeled diagnostics", () => {
      const realErrors = [
        "Your session has been revoked on another device. Please run /login to continue.",
        "You have been signed out due to inactivity. Please log in again.",
        "We could not verify your credentials. Please sign in again.",
        "Authentication failed: bad signature",
        "Authentication failed: your token is invalid",
        "OAuth token has expired, please obtain a new token or refresh your existing token.",
      ];
      for (const line of realErrors) {
        expect(authErrorOf("codex", line)).not.toBeNull();
      }
    });
  });

  describe("ignore boxed multiline renewal warnings while keeping independent failures", () => {
    it("ignores boxed multiline renewal warnings in usage command output", () => {
      const boxedCases = [
        ["│ Your login expires in 3 days │", "│ · run /login to renew │"].join("\n"),
        [
          "╭────────────────────────────────╮",
          "│ ⚠ Your login expires in 3 days │",
          "│   · run /login to renew        │",
          "╰────────────────────────────────╯",
        ].join("\n"),
        ["| Your login expires in 3 days |", "| · run /login to renew        |"].join("\n"),
        ["┃ Your login expires in 3      ┃", "┃ days · run /login to renew   ┃"].join("\n"),
      ];
      for (const box of boxedCases) {
        expect(isExpiryWarning(box)).toBe(true);
        expect(isAuthErrorLine(box)).toBe(false);
        expect(authErrorOf("claude", box)).toBeNull();
      }
    });

    it("preserves an independent real failure after a boxed renewal warning", () => {
      const boxedWarningThenFailure = [
        "│ Your login expires in 3 days │",
        "│ · run /login to renew        │",
        "│ Not logged in · Please run /login │",
      ].join("\n");
      expect(authErrorOf("claude", boxedWarningThenFailure)).toMatch(/Not logged in/);

      const boxedWarningThenIndependentCommand = [
        "│ Your login expires in 3 days   │",
        "│ Please run /login to continue  │",
      ].join("\n");
      expect(authErrorOf("claude", boxedWarningThenIndependentCommand)).toMatch(/Please run \/login to continue/);

      const boxedIncompleteThenFailure = [
        "│ Your login expires in 3 │",
        "│ Not logged in           │",
      ].join("\n");
      expect(authErrorOf("claude", boxedIncompleteThenFailure)).toMatch(/Not logged in/);
    });

    it("does not misclassify a boxed real failure without an expiry warning as an expiry warning", () => {
      const boxedReal = "│ Session expired. Please log in again │";
      expect(isExpiryWarning(boxedReal)).toBe(false);
      expect(authErrorOf("claude", boxedReal)).toBe(`claude: ${boxedReal}`);
    });
  });
});
