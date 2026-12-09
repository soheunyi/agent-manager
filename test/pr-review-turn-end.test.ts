import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { WorkerEvent } from "../server/health.ts";
import { publishFinishedReview } from "../server/prReview.ts";

const run = promisify(execFile);
const helper = resolve("plugin/skills/agent-manager/pr_review.py");
const ticket = "0123456789abcdef";
const sha = "a".repeat(40);
const marker = `<!-- am-review sha=${sha} -->`;
const body = "No findings\n\nTypecheck passed.";
const finished: WorkerEvent = {
  kind: "finished", status: "idle", ref: "w1:p2", idea: null, label: `review-pr-87-${ticket}`,
};
const turnEnd = (event = finished) => publishFinishedReview("Agent Manager", event);

let home: string;
let db: DatabaseSync;
function seed(state: string, head = sha, claim = ticket) {
  db.prepare("insert into heads(pr,sha,base,author,state,ticket,body) values(87,?,?,'agy',?,?,?)")
    .run(head, "b".repeat(40), state, claim, state === "ready" ? body : null);
}
function comments(): { body: string }[] {
  return readFileSync(join(home, "comments"), "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line));
}
const ghCalls = () => readFileSync(join(home, "calls"), "utf8");

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "am-review-turn-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("PATH", home + ":" + process.env.PATH);
  writeFileSync(join(home, "comments"), "");
  writeFileSync(join(home, "calls"), "");
  writeFileSync(join(home, "gh"), `#!/usr/bin/env python3
import json, sys
from pathlib import Path
home = Path.home()
args = sys.argv[1:]
with (home / "calls").open("a") as f:
    print(" ".join(args), file=f)
user = {"login": "soheunyi"}
pull = {"number": 87, "state": "open", "draft": False, "user": user, "head": {"sha": "${sha}"}}
if args[-1] == "user":
    result = user
elif args[-1].endswith("/pulls?state=open&per_page=100"):
    result = [[pull]]
elif args[-1].endswith("/pulls/87"):
    result = pull
elif args[-1].endswith("/issues/87/comments?per_page=100"):
    result = [[json.loads(line) for line in (home / "comments").read_text().splitlines()]]
elif "POST" in args and "repos/soheunyi/agent-manager/issues/87/comments" in args:
    result = {"user": user, "body": json.load(sys.stdin)["body"], "html_url": "https://example.test/comment"}
    with (home / "comments").open("a") as f:
        print(json.dumps(result), file=f)
else:
    sys.exit("unexpected gh call: " + str(args))
print(json.dumps(result))
`, { mode: 0o700 });
  await run("python3", [helper, "publish-ready", `review-pr-87-${ticket}`]);
  db = new DatabaseSync(join(home, ".config/agent-manager/reviews/pr-review.db"));
});
afterEach(() => {
  db.close();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

it("posts the finished worker's saved head and records the published review", async () => {
  seed("running");
  seed("ready", "c".repeat(40), "fedcba9876543210");
  const file = join(home, "body");
  writeFileSync(file, body);
  await run("python3", [helper, "finish", ticket, "--body-file", file], {
    env: { ...process.env, AM_REVIEW_SAVE_ONLY: "1" },
  });
  expect(ghCalls()).toBe("");
  await turnEnd();
  expect(comments().map(c => c.body)).toEqual([`Independent review of commit \`${sha}\`.\n\n${body}\n\n${marker}`]);
  expect(db.prepare("select state, body from heads where ticket=?").get(ticket)).toEqual({ state: "done", body: null });
  expect(db.prepare("select sha, report, result from reviews").all()).toEqual([{ sha, report: body, result: "clean" }]);
  expect(db.prepare("select count(*) as n from heads where state='ready'").get()).toEqual({ n: 1 });
});

it("adopts an existing SHA marker without posting a second comment", async () => {
  seed("ready");
  writeFileSync(join(home, "comments"), JSON.stringify({
    user: { login: "soheunyi" }, body: `${body}\n\n${marker}`, html_url: "https://example.test/prior",
  }) + "\n");
  await turnEnd();
  expect(ghCalls()).not.toContain("POST");
  expect(db.prepare("select url from reviews").get()).toEqual({ url: "https://example.test/prior" });
  expect(db.prepare("select state from heads").get()).toEqual({ state: "done" });
});

it("ignores ordinary workers and unfinished review turns", async () => {
  seed("ready");
  vi.stubEnv("PATH", home); // These events should not even launch the Python helper.
  await turnEnd({ ...finished, label: "builder" });
  await turnEnd({ ...finished, kind: "blocked" });
  await publishFinishedReview("Other project", finished);
  expect(ghCalls()).toBe("");
  expect(db.prepare("select state from heads").get()).toEqual({ state: "ready" });
});

it("ignores missing, mismatched and non-ready claims before calling gh", async () => {
  await turnEnd();
  seed("running");
  await turnEnd();
  seed("ready", "c".repeat(40), "fedcba9876543210");
  await turnEnd({ ...finished, label: "review-pr-88-fedcba9876543210" });
  expect(ghCalls()).toBe("");
});

it("posts once when a coordinator wake and a turn end race", async () => {
  seed("ready");
  const manager = createServer((_req, res) => {
    res.end(JSON.stringify({ workstream: { name: "Agent Manager" }, prReviewWake: true, workers: [] }));
  });
  await new Promise<void>(r => manager.listen(0, "127.0.0.1", r));
  try {
    writeFileSync(join(home, ".config/agent-manager/token"), "fixture");
    const wake = () => run("python3", [helper, "wake", "--actor", "w1:p1"], {
      env: { ...process.env, AM_PORT: String((manager.address() as AddressInfo).port) },
    });
    await Promise.all([wake(), turnEnd()]);
    await wake();
    expect(comments()).toHaveLength(1);
    expect(db.prepare("select state from heads").get()).toEqual({ state: "done" });
  } finally {
    await new Promise<void>(r => manager.close(() => r()));
  }
});
