import { expect, it } from "vitest";
import { authErrorOf, stripExpiryWarnings } from "../server/usage.ts";

it.each(["Authentication failed:", "Auth failed:", "Authentication failure:", "Error: 401 Unauthorized:",
  "HTTP 401 Unauthorized:", "API Error: 401 (Unauthorized):", "API Error: 403 Forbidden:"])(
  "uses %s as a frame for pretty JSON", (header) => {
    const message = "Your token has expired";
    const payload = { error: { message } };
    expect(authErrorOf("claude", header + " " + JSON.stringify(payload, null, 2))).toBe("claude: " + message);
    const warning = { message: "Your login expires tomorrow\n· run /login to renew" };
    expect(stripExpiryWarnings(header + " " + JSON.stringify(warning, null, 2))).not.toContain("/login");
  },
);
