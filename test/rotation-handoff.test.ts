import { describe, expect, it, vi } from "vitest";
import { finishRotation, RotationPanes } from "../server/rotationHandoff.ts";

function setup() {
  return {
    previousId: "old",
    ready: vi.fn(async () => {}),
    findReplacement: vi.fn(async (): Promise<string | null> => "new"),
    bind: vi.fn(),
    boot: vi.fn(async (_id: string) => {}),
    pause: vi.fn(async () => {}),
  };
}

describe("coordinator handoff", () => {
  it("waits through stale and absent rows, then binds before the first prompt", async () => {
    const ops = setup();
    ops.findReplacement.mockResolvedValueOnce("old").mockResolvedValueOnce(null);
    ops.boot.mockImplementation(async (id) => { expect(ops.bind).toHaveBeenCalledWith(id); });
    await finishRotation(ops);
    expect(ops.boot).toHaveBeenCalledExactlyOnceWith("new");
    expect(ops.pause).toHaveBeenCalledTimes(2);
  });

  it("keeps the previous binding if reconcile never verifies the fresh session", async () => {
    const ops = setup();
    ops.findReplacement.mockResolvedValue("old");
    await expect(finishRotation(ops)).rejects.toThrow("could not verify");
    expect(ops.bind).not.toHaveBeenCalled();
    expect(ops.boot).not.toHaveBeenCalled();
  });

  it("propagates a boot timeout without duplicating the prompt", async () => {
    const ops = setup();
    ops.boot.mockRejectedValue(new Error("prompt timeout"));
    await expect(finishRotation(ops)).rejects.toThrow("prompt timeout");
    expect(ops.boot).toHaveBeenCalledTimes(1);
  });

  it("excludes in-flight prompts and simultaneous rotations and releases failed sends", async () => {
    const panes = new RotationPanes();
    let rejectSend!: (err: Error) => void;
    const sent = panes.send("pane", () => new Promise<void>((_, reject) => { rejectSend = reject; }));
    expect(() => panes.begin("pane")).toThrow();
    rejectSend(new Error("disconnected"));
    await expect(sent).rejects.toThrow("disconnected");
    panes.begin("pane");
    expect(() => panes.begin("pane")).toThrow();
    const submit = vi.fn(async () => {});
    await expect(panes.send("pane", submit)).rejects.toThrow();
    expect(submit).not.toHaveBeenCalled();
    await panes.send("other-pane", submit);
    panes.end("pane");
    await panes.send("pane", submit);
    expect(submit).toHaveBeenCalledTimes(2);
  });
});
