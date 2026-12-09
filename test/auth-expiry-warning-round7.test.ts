import { describe, expect, it } from "vitest";
import { authErrorIn } from "../server/health.ts";
import { authErrorOf, isCliAuthLine, stripExpiryWarnings } from "../server/usage.ts";

describe("pane authentication diagnostics with multiple clauses", () => {
  it.each([
    "Error: Not logged in: this is the error message we check for.",
    "Error: 401 — authentication required — this is the test fixture.",
    "● Not logged in. I fixed this false positive.",
    "Not logged in. This is the test fixture in server/usage.ts.",
    "Warning: Session expired. Please run /login. I added this example.",
  ])("ignores commentary after the auth signal in %s", (line) => {
    expect(isCliAuthLine(line)).toBe(false);
    expect(authErrorIn(line)).toBeNull();
  });

  it.each([
    "Your session has expired, please log in again.",
    "Your subscription has expired, please run /login.",
    "Sorry, you are not logged in.",
    "Failed to refresh token: 401 Unauthorized",
    "Authentication failed because the token is invalid.",
    "OAuth token has expired, and cannot be refreshed.",
    "Please log in again so you can continue.",
    "Error: Not logged in: your token is invalid.",
    "Error: Not logged in: your account is unavailable.",
  ])("reports the sign-in failure in %s", (line) => {
    expect(isCliAuthLine(line)).toBe(true);
    expect(authErrorIn(line)).toBe(line);
    expect(authErrorOf("claude", line)).toBe(`claude: ${line}`);
  });
});

describe("renewal instructions in provider output", () => {
  const warning = "Your login expires in 3 days";
  const command = "run `/login`";
  const failure = "Please run `/login` to continue";
  it.each([" · ", "\n· "])("strips the entire backticked renewal hint with separator %j", (sep) => {
    for (const ending of ["", " to renew"]) {
      const banner = warning + sep + command + ending;
      expect(stripExpiryWarnings(banner)).not.toContain("/login");
      expect(authErrorIn(banner)).toBeNull();
      expect(authErrorOf("claude", banner)).toBeNull();
      expect(authErrorIn(`${banner}\n${failure}`)).toBe(failure);
      expect(authErrorOf("claude", `${banner}\n${failure}`)).toBe(`claude: ${failure}`);
    }
  });

  const header = "Command failed with exit code 1";
  const pretty = (error?: string) =>
    JSON.stringify({ response: [{ message: `${warning}\n· run /login to renew` }], error }, null, 2);

  it.each(["", "Warning: "])("decodes a pretty-printed payload with prefix %j between header and stderr", (prefix) => {
    const output = [header, prefix + pretty(), "Command exited."].join("\n");
    expect(stripExpiryWarnings(output)).not.toContain("/login");
    expect(authErrorOf("agy", output)).toBeNull();
  });

  it.each([
    ["Not logged in", pretty(), "retry later"],
    [header, pretty("Not logged in"), "retry later"],
    [header, pretty(), "Not logged in"],
  ])("preserves a separate failure before, within or after the payload", (...lines) => {
    expect(authErrorOf("agy", lines.join("\n"))).toBe("agy: Not logged in");
  });
});

describe("bare fences in a truncated pane before a quoted line", () => {
  it.each(["```", "~~~"])("aligns the scrolled-off closer and the later %s pair", (fence) => {
    const scan = (between: string) =>
      authErrorIn(["Session expired", fence, between, "> quote", fence, "Not logged in", fence].join("\n"));
    expect(scan("Please run /login")).toBe("Please run /login");
    expect(scan("ready")).toBeNull();
    expect(authErrorIn([fence, "> quote", "Not logged in", fence].join("\n"))).toBeNull();
    const tagged = ["Session expired", fence, "Please run /login", "> quote", fence + "text", "Not logged in", fence];
    expect(authErrorIn(tagged.join("\n"))).toBe("Please run /login");
  });
});
