import { expect, it } from "vitest";
import { authErrorIn } from "../server/health.ts";
import { authErrorOf, isCliAuthLine, reasonSlice } from "../server/usage.ts";

const message = "OAuth token has expired";
const payload = { type: "error", error: { type: "authentication_error", message } };
const frame = "API Error: 401 " + JSON.stringify(payload);

it.each(["Failed to authenticate.", "Authentication failed.", "Unable to authenticate!", "Error: Failed to authenticate."])(
  "reads the framed JSON following the diagnostic %s", (prefix) => {
    const line = prefix + " " + frame;
    expect(isCliAuthLine(line)).toBe(true);
    expect(authErrorIn(line)).toBe(reasonSlice(line));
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
  expect(isCliAuthLine(line)).toBe(true);
  expect(authErrorIn(line)).toBe(line);
  expect(authErrorOf("claude", line)).toBe("claude: " + line);
});

it.each([
  "The test printed this. " + frame,
  "I fixed the parser. Failed to authenticate. " + frame,
  'Authentication failed: "Please log in again" is the fixture.',
  'Auth error: "Not logged in',
])("keeps quoted commentary and incomplete diagnostics out of pane alerts", (line) => {
  expect(isCliAuthLine(line)).toBe(false);
  expect(authErrorIn(line)).toBeNull();
});
