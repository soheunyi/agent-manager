import { describe, expect, it } from "vitest";
import { authErrorOf } from "../server/usage.ts";

describe("Claude renewal hints wrapped inside the command", () => {
  const warning = "Your login expires in 3 days · run /login to\nrenew";
  const login = "Please run /login to continue";

  it("suppresses the entire hint in text and JSON command output", () => {
    expect(authErrorOf("claude", warning)).toBeNull();
    expect(authErrorOf("claude", JSON.stringify({ result: warning }))).toBeNull();
  });

  it("still reports the independent login instruction after the wrapped hint", () => {
    const text = `${warning}\n${login}`;
    expect(authErrorOf("claude", text)).toBe(`claude: ${login}`);
    expect(authErrorOf("claude", JSON.stringify({ result: text }))).toBe(`claude: ${login}`);
  });
});
