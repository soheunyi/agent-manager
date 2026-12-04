import { describe, expect, it } from "vitest";
import { formatStatusLine, parseStatusInput } from "../scripts/statusline.ts";
import { withStatusLine, withoutStatusLine } from "../scripts/skill.ts";

const both = { rate_limits: { five_hour: { used_percentage: 23.4, resets_at: 1 }, seven_day: { used_percentage: 41, resets_at: 2 } }, model: { display_name: "Opus" } };

describe("statusline parse and format", () => {
  it("reads both windows", () => {
    const r = parseStatusInput(JSON.stringify(both));
    expect(r.rateLimits).toEqual(both.rate_limits);
    expect(formatStatusLine(r.rateLimits, r.model)).toBe("5h 23% · 7d 41%");
  });
  it("reads one window", () => {
    const r = parseStatusInput(JSON.stringify({ rate_limits: { seven_day: { used_percentage: 5 } }, model: { display_name: "Opus" } }));
    expect(formatStatusLine(r.rateLimits, r.model)).toBe("7d 5%");
  });
  it("falls back to the model without rate_limits", () => {
    const r = parseStatusInput(JSON.stringify({ model: { display_name: "Opus" } }));
    expect(r.rateLimits).toBeNull();
    expect(formatStatusLine(r.rateLimits, r.model)).toBe("Opus");
  });
  it("does not throw on bad input and treats empty rate_limits as none", () => {
    expect(parseStatusInput("not json").rateLimits).toBeNull();
    expect(parseStatusInput('{"rate_limits":{}}').rateLimits).toBeNull();
    expect(formatStatusLine(null, null)).toBe("");
  });
});

describe("statusLine settings helpers", () => {
  const cmd = "'/bin/node' '/repo/scripts/statusline.ts'";
  it("adds ours when absent, then reports unchanged", () => {
    const a = withStatusLine({ x: 1 }, cmd);
    expect(a.result).toBe("added");
    expect(a.cfg.statusLine).toEqual({ type: "command", command: cmd });
    expect(withStatusLine(a.cfg, cmd).result).toBe("unchanged");
  });
  it("keeps a foreign statusLine", () => {
    const cfg = { statusLine: { type: "command", command: "my-line.sh" } };
    const r = withStatusLine(cfg, cmd);
    expect(r.result).toBe("foreign");
    expect(r.cfg).toBe(cfg);
  });
  it("removes only ours", () => {
    const ours = withStatusLine({}, cmd).cfg;
    expect(withoutStatusLine(ours)).toEqual({ cfg: {}, result: "removed" });
    const foreign = { statusLine: { type: "command", command: "my-line.sh" } };
    expect(withoutStatusLine(foreign).result).toBe("absent");
  });
});
