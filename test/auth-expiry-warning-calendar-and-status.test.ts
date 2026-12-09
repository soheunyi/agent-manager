import { expect, it } from "vitest";
import { authErrorOf, isAuthErrorLine } from "../server/usage.ts";

it.each(["on Dec 12 at 5pm", "tomorrow at 5pm", "today at noon", "tonight at 21:30 UTC", "on Dec 12\nat 5pm"])(
  "strips the renewal hint after %s and preserves a separate login instruction", (when) => {
    const banner = `Your login expires ${when} · run /login to renew`;
    const failure = "Please run /login to continue";
    expect(authErrorOf("claude", banner)).toBeNull();
    expect(authErrorOf("claude", banner + "\n" + failure)).toBe("claude: " + failure);
  },
);

it.each(["Your session has expired.", "Your credentials are invalid.", "Error: 401: your credentials are invalid"])(
  "recognizes a standalone credential failure in usage command output: %s", (line) => {
    expect(isAuthErrorLine(line)).toBe(true);
    expect(authErrorOf("claude", line)).toBe("claude: " + line);
  },
);

it.each(["Your credentials are valid.", "Your session has not expired.", "The file key is missing."])(
  "ignores a non-authentication status: %s", (line) => {
    expect(isAuthErrorLine(line)).toBe(false);
  },
);
