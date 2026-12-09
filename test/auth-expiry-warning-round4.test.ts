import { describe, expect, it } from "vitest";
import { authErrorOf, isAuthErrorLine, isCliAuthLine, isExpiryWarning } from "../server/usage.ts";
import { authErrorIn } from "../server/health.ts";

describe("PR #79 round 4 regressions", () => {
  describe("1. detect Codex refresh-token failure and multi-sentence CLI auth errors", () => {
    it("detects the Codex refresh-token failure in both pane and provider scanners (including 80-col wrapped)", () => {
      const codexMsg =
        "Your access token could not be refreshed because your refresh token was already used. Please log out and sign in again.";
      expect(authErrorIn(codexMsg)).toBe(codexMsg);
      expect(authErrorIn(`● ${codexMsg}`)).toMatch(/sign in again/);
      expect(authErrorIn(`│ ${codexMsg} │`)).toMatch(/sign in again/);
      expect(authErrorOf("codex", codexMsg)).toBe(`codex: ${codexMsg}`);

      const wrappedCodex = [
        "Your access token could not be refreshed because your refresh token was already",
        "used. Please log out and sign in again.",
      ].join("\n");
      expect(authErrorIn(wrappedCodex)).toBe("used. Please log out and sign in again.");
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
        expect(authErrorIn(`ok\n${line}`)).not.toBeNull();
        expect(authErrorOf("codex", line)).not.toBeNull();
      }
    });
  });

  describe("2. end fence suppression at the next TUI turn", () => {
    it("reports a genuine failure after an unfinished tagged code fence once a new TUI turn begins", () => {
      const tail = [
        "```text",
        "API Error: 401 unauthorized token",
        "❯ retry",
        "API Error: 401 unauthorized token",
      ].join("\n");
      expect(authErrorIn(tail)).toBe("API Error: 401 unauthorized token");

      const codexTurnTail = [
        "```text",
        "Not logged in",
        "› retry",
        "Not logged in · Please run /login",
      ].join("\n");
      expect(authErrorIn(codexTurnTail)).toBe("Not logged in · Please run /login");
    });

    it("reports a genuine failure after an unfinished bare fence or ASCII prompt turn boundary", () => {
      const bareFenceThenNewTurn = [
        "❯ show example",
        "```",
        "API Error: 401 unauthorized token",
        "❯ retry",
        "API Error: 401 unauthorized token",
      ].join("\n");
      expect(authErrorIn(bareFenceThenNewTurn)).toBe("API Error: 401 unauthorized token");

      const asciiPromptThenReal = [
        "```text",
        "API Error: 401 unauthorized token",
        "> retry",
        "API Error: 401 unauthorized token",
      ].join("\n");
      expect(authErrorIn(asciiPromptThenReal)).toBe("API Error: 401 unauthorized token");
    });

    it("keeps a closed code fence containing a blockquote or indented prompt suppressed", () => {
      const closedBlockquote = [
        "```text",
        "> quoted line",
        "API Error: 401 unauthorized token",
        "```",
      ].join("\n");
      expect(authErrorIn(closedBlockquote)).toBeNull();

      const closedIndentedPrompt = [
        "● Example transcript:",
        "```text",
        "  ❯ retry",
        "  API Error: 401 unauthorized token",
        "```",
      ].join("\n");
      expect(authErrorIn(closedIndentedPrompt)).toBeNull();
    });
  });

  describe("3. ignore boxed multiline renewal warnings while keeping independent failures", () => {
    it("ignores boxed multiline renewal warnings in both scanners", () => {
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
        expect(authErrorIn(box)).toBeNull();
      }
    });

    it("preserves an independent real failure after a boxed renewal warning", () => {
      const boxedWarningThenFailure = [
        "│ Your login expires in 3 days │",
        "│ · run /login to renew        │",
        "│ Not logged in · Please run /login │",
      ].join("\n");
      expect(authErrorOf("claude", boxedWarningThenFailure)).toMatch(/Not logged in/);
      expect(authErrorIn(boxedWarningThenFailure)).toMatch(/Not logged in/);

      const boxedWarningThenIndependentCommand = [
        "│ Your login expires in 3 days   │",
        "│ Please run /login to continue  │",
      ].join("\n");
      expect(authErrorOf("claude", boxedWarningThenIndependentCommand)).toMatch(/Please run \/login to continue/);
      expect(authErrorIn(boxedWarningThenIndependentCommand)).toMatch(/Please run \/login to continue/);

      const boxedIncompleteThenFailure = [
        "│ Your login expires in 3 │",
        "│ Not logged in           │",
      ].join("\n");
      expect(authErrorOf("claude", boxedIncompleteThenFailure)).toMatch(/Not logged in/);
      expect(authErrorIn(boxedIncompleteThenFailure)).toMatch(/Not logged in/);
    });

    it("does not misclassify a boxed real failure without an expiry warning as an expiry warning", () => {
      const boxedReal = "│ Session expired. Please log in again │";
      expect(isExpiryWarning(boxedReal)).toBe(false);
      expect(authErrorIn(boxedReal)).toBe(boxedReal);
      expect(authErrorOf("claude", boxedReal)).toBe(`claude: ${boxedReal}`);
    });
  });

  describe("4. reject assistant prose that begins with or discusses an auth phrase", () => {
    it("ignores assistant sentences beginning with an auth phrase", () => {
      const proseLines = [
        "● Not logged in is the error message we check for in this test.",
        "Not logged in is the error message we check for in this test.",
        "● Please run /login is the renewal command in the warning banner.",
        "● Session expired triggers a sign-in alert in health.ts.",
        "● Invalid API credentials should still block new workers.",
        "● OAuth token has expired appears inside the framed JSON payload.",
        "● Authentication failed was previously matched as a plain line.",
        "● 401 unauthorized token does not fire inside an open fence.",
        "● Please log in again no longer fires when quoted.",
        "● Not logged in and Session expired are both covered by the suite.",
        "● Run /login to renew is part of the expiry notice.",
        "● Not logged in (the Claude error) should still trigger an alert.",
        "● Not logged in, which means the user must sign in again.",
        "● Not logged in, the error string from Claude Code.",
        "● Not logged in -> marks the provider unavailable.",
        "● Not logged in → marks the provider unavailable.",
        "● Not logged in vs a renewal warning.",
        "● Not logged in inside a code fence.",
        "● Not logged in: this is the error message we check for.",
        "● I verified the parser on this output. Not logged in",
        "● Here is what the CLI prints. Please log in again.",
      ];
      for (const line of proseLines) {
        expect(isCliAuthLine(line), line).toBe(false);
        expect(authErrorIn(line), line).toBeNull();
      }
    });
  });
});
