import { expect, it, vi } from "vitest";
import { probeCodexPane } from "../scripts/check-codex-remote.ts";

const pane = "w8:pZ";
const value = "00000000-0000-0000-0000-000000000001";
const agent = { agent: "codex", pane_id: pane, agent_session: { value } };

it.each([[true, "loaded"], [false, "not-loaded"], [null, "unknown"]] as const)(
  "reports app-server result %s without claiming end-to-end phone access", async (result, expected) => {
    const lookup = vi.fn(async () => agent);
    const loaded = vi.fn(async () => result);
    expect(await probeCodexPane(pane, lookup, loaded)).toBe(expected);
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(loaded).toHaveBeenCalledExactlyOnceWith(value);
  });

it("rejects changed sessions, missing IDs, wrong panes and providers", async () => {
  const lookup = vi.fn().mockResolvedValueOnce(agent)
    .mockResolvedValueOnce({ ...agent, agent_session: { value: value.slice(0, -1) + "2" } });
  await expect(probeCodexPane(pane, lookup, async () => true)).rejects.toThrow(/changed/);
  const loaded = vi.fn();
  for (const invalid of [null, { ...agent, agent: "claude" }, { ...agent, pane_id: "w2:pY" },
    { ...agent, agent_session: null }, { ...agent, agent_session: { value, agent: "claude" } }]) {
    await expect(probeCodexPane(pane, async () => invalid, loaded)).rejects.toThrow();
  }
  expect(loaded).not.toHaveBeenCalled();
});
