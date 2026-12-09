import { expect, it } from "vitest";
import { authErrorIn } from "../server/health.ts";
import { authErrorOf, isAuthErrorLine } from "../server/usage.ts";

it.each(["```", "~~~"])("keeps a failure between the scrolled-off closer and a %s blockquote example", (f) => {
  const scan = (between: string) => authErrorIn(['  "status": "ok"', f, between, f, "> quoted line", "hello", f].join("\n"));
  expect(scan("Not logged in")).toBe("Not logged in");
  expect(scan("ready")).toBeNull();
  const hidden = ["Session expired", f, "ready", f, "> quote", "Not logged in", f];
  expect(authErrorIn(hidden.join("\n"))).toBeNull();
});

it.each([
  ["```text", "Session expired", "> retry", "```", "Not logged in", "```"],
  ["````text", "Not logged in", "> retry", "```text", "Session expired", "```", "````md", "Not logged in", "````"],
])("keeps complete fenced examples after an ASCII prompt hidden", (...lines) => {
  expect(authErrorIn(lines.join("\n"))).toBeNull();
  expect(authErrorIn([...lines, "Invalid API credentials"].join("\n"))).toBe("Invalid API credentials");
});

it("keeps a completed turn separate from the next unfinished example", () => {
  const tail = ["❯ show example", "```", "Not logged in", "```", "> retry", "Session expired", "```", "Not logged in"];
  expect(authErrorIn(tail.join("\n"))).toBe("Session expired");
});

it.each(["on Dec 12 at 5pm", "tomorrow at 5pm", "today at noon", "tonight at 21:30 UTC", "on Dec 12\nat 5pm"])(
  "strips the renewal hint after %s and preserves a separate login instruction", (when) => {
    const banner = `Your login expires ${when} · run /login to renew`;
    const failure = "Please run /login to continue";
    expect(authErrorOf("claude", banner)).toBeNull();
    expect(authErrorIn(banner)).toBeNull();
    expect(authErrorOf("claude", banner + "\n" + failure)).toBe("claude: " + failure);
    expect(authErrorIn(banner + "\n" + failure)).toBe(failure);
  },
);

it.each(["Your session has expired.", "Your credentials are invalid.", "Error: 401: your credentials are invalid"])(
  "recognizes a standalone credential failure in both sources: %s", (line) => {
    expect(isAuthErrorLine(line)).toBe(true);
    expect(authErrorOf("claude", line)).toBe("claude: " + line);
    expect(authErrorIn(line)).toBe(line);
  },
);

it.each(["Your credentials are valid.", "Your session has not expired.", "The file key is missing."])(
  "ignores a non-authentication status: %s", (line) => {
    expect(isAuthErrorLine(line)).toBe(false);
    expect(authErrorIn(line)).toBeNull();
  },
);
