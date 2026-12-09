import { describe, expect, it } from "vitest";
import { authErrorOf, isAuthErrorLine, isExpiryWarning, stripExpiryWarnings } from "../server/usage.ts";

describe("PR #79 round 3 regressions", () => {
  describe("preserve a real failure after a wrapped expiry warning", () => {
    it("does not consume a next-line sign-in failure as the expiry time unit", () => {
      const text = "Your login expires in 3\nNot logged in";
      expect(isAuthErrorLine(text)).toBe(true);
      expect(authErrorOf("claude", text)).toBe("claude: Not logged in");
    });

    it("does not consume a next-line sign-in failure after dangling 'on' or 'at'", () => {
      for (const text of ["Your login expires on\nNot logged in", "Your login expires at\nNot logged in"]) {
        expect(authErrorOf("claude", text)).toBe("claude: Not logged in");
      }
    });

    it("still suppresses a genuine wrapped time unit and renew hint", () => {
      for (const text of [
        "Your login expires in 3\ndays · run /login to renew",
        "Your login expires in 24h · run /login to renew",
        "Your login expires in less than an hour · run /login to renew",
        "Your login expires at 5:30pm · run /login",
      ]) {
        expect(authErrorOf("claude", text)).toBeNull();
      }
    });
  });

  describe("decode prefixed (framed) JSON before stripping renewal warnings", () => {
    it("ignores a framed JSON renewal-only warning in usage command output", () => {
      const cases = [
        'Warning: {"message":"Your login expires in 3 days\\n· run /login to renew"}',
        '⎿ Warning: {"message":"Your login expires in 3 days\\n· run /login to renew"}',
        'API Warning: {"message":"Your login expires in 3 days\\n· run /login to renew"}',
        '│ Warn: {"message":"Your login expires in 3 days\\n· run /login to renew"} │',
      ];
      for (const line of cases) {
        expect(isExpiryWarning(line)).toBe(true);
        expect(isAuthErrorLine(line)).toBe(false);
        expect(stripExpiryWarnings(line)).not.toContain("/login");
        expect(authErrorOf("claude", line)).toBeNull();
      }
    });

    it("still reports a separate real failure alongside a framed JSON renewal warning", () => {
      const sameField =
        'Warning: {"message":"Your login expires in 3 days\\n· run /login to renew\\nNot logged in"}';
      expect(authErrorOf("claude", sameField)).toBe("claude: Not logged in");

      const separateField =
        'Warning: {"warning":"Your login expires in 3 days\\n· run /login to renew","error":"OAuth token has expired"}';
      expect(authErrorOf("claude", separateField)).toBe("claude: OAuth token has expired");

      const nextLine = [
        'Warning: {"message":"Your login expires in 3 days\\n· run /login to renew"}',
        "Not logged in · Please run /login",
      ].join("\n");
      expect(authErrorOf("claude", nextLine)).toBe("claude: Not logged in · Please run /login");

      const wrappedInFramedJson = 'Warning: {"message":"Your login expires in 3\\nNot logged in"}';
      expect(authErrorOf("claude", wrappedInFramedJson)).toBe("claude: Not logged in");
    });
  });
});
