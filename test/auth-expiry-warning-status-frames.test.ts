import { expect, it } from "vitest";
import { authErrorIn } from "../server/health.ts";
import { authErrorOf, isCliAuthLine, stripExpiryWarnings } from "../server/usage.ts";

it.each(["Authentication failed:", "Auth failed:", "Authentication failure:", "Error: 401 Unauthorized:",
  "HTTP 401 Unauthorized:", "API Error: 401 (Unauthorized):", "API Error: 403 Forbidden:"])(
  "uses %s as a frame for both compact and pretty JSON", (header) => {
    const message = "Your token has expired";
    const payload = { error: { message } };
    const line = header + " " + JSON.stringify(payload);
    expect(isCliAuthLine(line)).toBe(true);
    expect(authErrorIn(line)).toBe(line);
    expect(authErrorOf("claude", header + " " + JSON.stringify(payload, null, 2))).toBe("claude: " + message);
    const warning = { message: "Your login expires tomorrow\n· run /login to renew" };
    expect(stripExpiryWarnings(header + " " + JSON.stringify(warning, null, 2))).not.toContain("/login");
  },
);

it.each([
  "Failed to authenticate. API Error: 401 Unauthorized",
  "Authentication failed. API Error: 401 Unauthorized",
  "Failed to authenticate: API Error: 401: Your token has expired",
  "Error: Failed to authenticate. API Error: 401: Your token has expired",
  'Failed to authenticate. Auth error: "Not logged in. Please run /login."',
])("reports the plain diagnostic following its secondary label: %s", (line) => {
  expect(isCliAuthLine(line)).toBe(true);
  expect(authErrorIn(line)).toBe(line);
});

it.each([
  "This is the fixture. API Error: 401 Unauthorized",
  'Error: 401 this is the fixture: {"message":"Not logged in"}',
])("ignores commentary around a CLI label: %s", (line) => expect(authErrorIn(line)).toBeNull());
