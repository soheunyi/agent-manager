import { expect, it } from "vitest";
import { authErrorOf } from "../server/usage.ts";

const message = "OAuth token has expired";
const payload = { type: "error", error: { type: "authentication_error", message } };
const frame = "API Error: 401 " + JSON.stringify(payload);

it.each(["Failed to authenticate.", "Authentication failed.", "Unable to authenticate!", "Error: Failed to authenticate."])(
  "reads the framed JSON following the diagnostic %s", (prefix) => {
    const line = prefix + " " + frame;
    expect(authErrorOf("claude", line)).toBe("claude: " + message);
  },
);

it("decodes a pretty-printed command error following the diagnostic prefix", () => {
  const output = "Failed to authenticate. API Error: 401 " + JSON.stringify(payload, null, 2);
  expect(authErrorOf("claude", output)).toBe("claude: " + message);
});

it("returns the nested message when the error type also matches", () => {
  const output = 'Failed to authenticate. API Error: 401 {"error":{"type":"unauthorized","message":"Your token has expired"}}';
  expect(authErrorOf("claude", output)).toBe("claude: Your token has expired");
});

it.each([
  'Authentication error: "Your token has expired"',
  'Authentication failed: "Please log in again"',
  'Auth error: "Not logged in. Please run /login."',
  'Auth failed: "bad signature"',
])("accepts quoted detail after an auth label: %s", (line) => {
  expect(authErrorOf("claude", line)).toBe("claude: " + line);
});
