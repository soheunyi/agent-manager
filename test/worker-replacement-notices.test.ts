import { expect, it } from "vitest";
import { fixture } from "./idleWorkerFixture.ts";

it.each([true, false])("records the old worker exit across replacement (prompt failure %s)", async failed => {
  const w = fixture();
  await w.idleWorkers(1);
  const old = w.snapshot.agents[0]!.id;
  if (failed) {
    w.promptAgent.mockRejectedValueOnce(Error("prompt failed"));
    await expect(w.run("next")).rejects.toThrow("prompt failed");
  } else {
    await expect(w.run("next")).resolves.toMatchObject({ decision: "fresh-session", pane: "p1" });
  }
  await w.refresh();
  expect(w.snapshot.agents.find(a => a.id === old)?.stopped?.paneId).toBe("p1");
  expect(w.snapshot.agents.find(a => a.id !== old)?.dispatch).toBeDefined();
});
