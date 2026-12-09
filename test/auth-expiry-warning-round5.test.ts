import { describe, expect, it } from "vitest";
import { authErrorIn } from "../server/health.ts";
import { authErrorOf } from "../server/usage.ts";

describe("Claude sign-in diagnostics in a pane", () => {
  it("keeps the error between an ASCII prompt and the next tagged fence visible", () => {
    const error = "API Error: 401 unauthorized token";
    const tail = ["```text", "Session expired", "> retry", error, "```text", "Not logged in", "```"];
    expect(authErrorIn(tail.join("\n"))).toBe(error);
    expect(authErrorIn(["```text", "> quoted line", error, "```"].join("\n"))).toBeNull();
  });

  it("keeps a blockquote and nested example inside a closed outer fence", () => {
    const tail = ["````md", "> quoted line", "Session expired", "```text", "Not logged in", "```", "````"];
    expect(authErrorIn(tail.join("\n"))).toBeNull();
  });

  it.each(['Error: "Not logged in"', "Please run `/login`"])("preserves the only auth signal in %s", (line) => {
    expect(authErrorIn(line)).toBe(line);
  });

  it.each(['Error: "Not logged in" is the test fixture.', "Please run `/login` is the test fixture."])(
    "ignores a discussion of the diagnostic in %s",
    (line) => expect(authErrorIn(line)).toBeNull(),
  );

  it("keeps a heavy-bordered JSON example inside a code fence hidden", () => {
    const tail = ["┃ ```json ┃", '┃ API Error: 401 {"message":"Not logged in"} ┃', "┃ ``` ┃"];
    expect(authErrorIn(tail.join("\n"))).toBeNull();
  });

  const jsonError = 'API Error: 401 {"message":"Not logged in"}';
  it.each([`┃ ${jsonError} ┃`, `║ ${jsonError}. ║`, `${jsonError}.`])("reads the framed JSON in %s", (line) => {
    expect(authErrorIn(line)).toBe(line);
  });
});

describe("Claude renewal hints wrapped inside the command", () => {
  const warning = "Your login expires in 3 days · run /login to\nrenew";
  const login = "Please run /login to continue";

  it("suppresses the entire hint in both scanners and in a CLI JSON result", () => {
    expect(authErrorIn(warning)).toBeNull();
    expect(authErrorOf("claude", warning)).toBeNull();
    expect(authErrorOf("claude", JSON.stringify({ result: warning }))).toBeNull();
    expect(authErrorIn(`Warning: ${JSON.stringify({ message: warning })}`)).toBeNull();
  });

  it("still reports the independent login instruction after the wrapped hint", () => {
    const text = `${warning}\n${login}`;
    expect(authErrorIn(text)).toBe(login);
    expect(authErrorOf("claude", text)).toBe(`claude: ${login}`);
    expect(authErrorOf("claude", JSON.stringify({ result: text }))).toBe(`claude: ${login}`);
  });
});
