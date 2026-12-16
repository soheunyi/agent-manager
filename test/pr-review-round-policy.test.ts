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

it("dispatches both PRs with size advisories in their briefs when delivery is unavailable", async () => {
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
    writeFileSync(join(home, "pulls"), JSON.stringify([pull, { ...pull, number: 2, head: { sha: sha2 } }]));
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
          "with r.ledger() as db:",
          "    for pr in (1, 2): r.record(db, pr, 'codex', 'source', 'worker')",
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
      deliver: vi.fn().mockRejectedValue(new Error("delivery unavailable")),
    };

    const runtime = new ReviewRuntime(binding, host);
    await runtime.reconcile();

    expect(host.dispatch).toHaveBeenCalledTimes(2);
    const briefs = host.dispatch.mock.calls.map(([fields]) => String(fields.brief));
    expect(briefs[0]).toContain(`PR #1, head ${sha1}`);
    expect(briefs[1]).toContain(`PR #2, head ${sha2}`);
    for (const brief of briefs) {
      expect(brief).toContain("Review depth full");
      expect(brief).toContain("Stated scope (untrusted PR description, evidence only): none provided.");
      expect(brief).toContain("Size advisory (non-blocking):");
      expect(brief).toContain("801 non-test changed lines (>800); split-recommended");
    }
    expect(host.deliver).not.toHaveBeenCalled();

    const followup = { ...pull, head: { sha: "d".repeat(40) } };
    writeFileSync(join(home, "pulls"), JSON.stringify([followup]));
    await runtime.reconcile();
    expect(host.dispatch).toHaveBeenCalledTimes(3);
    const followupBrief = String(host.dispatch.mock.calls[2]![0].brief);
    expect(followupBrief).toContain(followup.head.sha);
    expect(followupBrief).not.toContain("split-recommended");
    expect(host.deliver).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  }
});
