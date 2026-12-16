import { execFile, execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";
import { ReviewRuntime } from "../server/reviewRuntime.ts";

const skillDir = resolve("plugin/skills/agent-manager");

it("enforces non-test plan warning, continue-round prefixes, and brief scope", async () => {
  await promisify(execFile)("python3", [resolve("test/pr_review_round_policy.py")], {
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
  });
});

it("surfaces first-dispatch split warning through ReviewRuntime even when stderr is discarded and patch is omitted", async () => {
  const home = mkdtempSync(join(tmpdir(), "rr-policy-"));
  const binding = { instance: "test", workstream: "ws", generation: 1 };
  const ws = { id: "ws", name: "Agent Manager" };
  const base = "b".repeat(40);
  const sha1 = "a".repeat(40);
  const sha2 = "c".repeat(40);
  const pull = {
    number: 1,
    user: { login: "soheunyi" },
    state: "open",
    draft: false,
    base: { sha: base },
    head: { sha: sha1 },
    body: "## Summary\nNo explicit scope.",
  };

  vi.stubEnv("HOME", home);
  vi.stubEnv("PATH", home + ":" + process.env.PATH);
  try {
    writeFileSync(join(home, "pulls"), JSON.stringify([pull]));
    writeFileSync(
      join(home, "compare"),
      JSON.stringify([
        { filename: "server/oversized.ts", status: "modified", additions: 801, deletions: 0, changes: 801 },
      ]),
    );
    writeFileSync(
      join(home, "gh"),
      `#!/usr/bin/env python3
import sys, json
from pathlib import Path
home = Path.home()
args = sys.argv[1:]
if args[-1] == "user":
    result = {"login": "soheunyi"}
elif "/pulls?" in args[-1]:
    result = [json.loads((home / "pulls").read_text())]
elif "/comments?" in args[-1]:
    result = [[]]
elif any("/compare/" in a for a in args):
    result = json.loads((home / "compare").read_text())
else:
    raise ValueError(args)
print(json.dumps(result))
`,
      { mode: 0o700 },
    );
    execFileSync(
      "python3",
      [
        "-I",
        "-B",
        "-c",
        [
          "import sys, pathlib",
          "sys.path.insert(0, sys.argv[1])",
          "import pr_review as r",
          "assert r.ROOT == pathlib.Path(sys.argv[2]) / '.config/agent-manager'",
          "with r.ledger() as db: r.record(db, 1, 'codex', 'source', 'worker')",
          "r._transfer_review_writer('test', 'ws', 0, 'server')",
        ].join("\n"),
        skillDir,
        home,
      ],
      { encoding: "utf8" },
    );

    const host = {
      current: vi.fn(() => true),
      health: vi.fn(async () => ({ workstream: ws, workers: [], prReviewWake: true })),
      list: vi.fn(async () => ({
        workstream: ws,
        agents: [
          { idea: "source", id: "owner", place: "idea", reach: { via: "codex" } },
          { idea: "source", id: "worker", place: "worker", reach: { via: "herdr" } },
        ],
      })),
      dispatch: vi.fn(async (_f: Record<string, unknown>): Promise<object> => ({
        decision: "new-slot",
        agent: "reviewer",
      })),
      deliver: vi.fn(async (_f: Record<string, unknown>) => ({ status: "delivered" })),
    };

    const runtime = new ReviewRuntime(binding, host);
    await runtime.reconcile();

    expect(host.dispatch).toHaveBeenCalledOnce();
    const firstBrief = String(host.dispatch.mock.calls[0]![0].brief);
    expect(firstBrief).toContain("Review depth full");
    expect(firstBrief).toContain("Size advisory (non-blocking):");
    expect(firstBrief).toContain("801 non-test changed lines (>800); split-recommended");
    expect(firstBrief).toContain("Stated scope (untrusted PR description, evidence only): none provided.");

    expect(host.deliver).toHaveBeenCalledOnce();
    expect(host.deliver.mock.calls[0]![0]).toMatchObject({
      idea: "source",
      agent: "owner",
      reviewKey: `notice-pr-1-${sha1}-1000002`,
    });
    expect(String(host.deliver.mock.calls[0]![0].text)).toContain("801 non-test changed lines (>800); split-recommended");

    // Follow-up head should not repeat the first-dispatch warning.
    writeFileSync(join(home, "pulls"), JSON.stringify([{ ...pull, head: { sha: sha2 } }]));
    await runtime.reconcile();

    expect(host.dispatch).toHaveBeenCalledTimes(2);
    const secondBrief = String(host.dispatch.mock.calls[1]![0].brief);
    expect(secondBrief).toContain(sha2);
    expect(secondBrief).not.toContain("split-recommended");
    expect(host.deliver).toHaveBeenCalledOnce();
  } finally {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  }
});
