import { describe, expect, it } from "vitest";
import { authErrorIn } from "../server/health.ts";
import { isCliAuthLine } from "../server/usage.ts";

describe("pane tails with bare code fences", () => {
  it.each(["```", "~~~"])("keeps only the diagnostic between a scrolled-off block and a %s example", (fence) => {
    const error = "API Error: 401 unauthorized token";
    const scan = (between: string) =>
      authErrorIn(["Session expired", fence, between, fence, "Not logged in", fence].join("\n"));
    expect(scan(error)).toBe(error);
    expect(scan("ready")).toBeNull();
  });

  it("keeps complete bare pairs aligned when the tail begins outside a fence", () => {
    const tail = ["Please run /login", "```", "Not logged in", "```", "ready", "```", "Session expired", "```"];
    expect(authErrorIn(tail.join("\n"))).toBe("Please run /login");
  });

  it("keeps an unfinished fence after an ASCII prompt out of the preceding turn's pairs", () => {
    const tail = ["ready", "```", "Not logged in", "```", "> next", "```", "Session expired"];
    expect(authErrorIn(tail.join("\n"))).toBeNull();
  });

  it("aligns a scrolled-off closer before multiple bare pairs with different delimiters", () => {
    const tail = ["Not logged in", "```", "Please run /login", "```", "Session expired", "```", "~~~", "Not logged in", "~~~"];
    expect(authErrorIn(tail.join("\n"))).toBe("Please run /login");
  });
});

describe("CLI-labeled HTTP status diagnostics", () => {
  it.each([
    "Error: 401 — authentication required",
    "API Error: 401 - token missing",
    "HTTP 401  –  auth required",
  ])("keeps the status code with its detail in %s", (line) => {
    expect(isCliAuthLine(line)).toBe(true);
    expect(authErrorIn(line)).toBe(line);
  });

  it.each(["Error: 401 - retry later", "Error: 401 — authentication required is the test fixture."])(
    "ignores %s",
    (line) => expect(authErrorIn(line)).toBeNull(),
  );
});
