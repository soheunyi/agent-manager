import { afterEach, expect, it, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { HubActions, configuredAction } from "../server/hubActions.ts";
import { HubStore } from "../server/hubStore.ts";
import { computeSshKeySha256Fingerprint, submitPinnedBatch } from "../server/remoteHerdrRunner.ts";

const roots: string[] = [];
const dir = () => {
  const root = fs.mkdtempSync("/tmp/huba-");
  roots.push(root);
  return root;
};
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

const item = { kind: "github.pr", name: "check", repo: "org/project", number: 17, machine: "laptop" };
function catalog() {
  const file = path.join(dir(), "actions.json");
  fs.writeFileSync(file, JSON.stringify([item]), { mode: 0o600 });
  return file;
}

it("binds the decision to the requesting machine, action definition and a single UUID", async () => {
  const db = new DatabaseSync(":memory:");
  const file = catalog();
  const run = vi.fn(async () => "PR 17 open");
  const broker = new HubActions(db, file, run);
  const id = randomUUID(), phone = randomUUID();
  try {
    expect(() => broker.request("cpu", "check", id, 1)).toThrow();
    expect(broker.request("laptop", "check", id, 1)?.state).toBe("pending");
    expect(run).not.toHaveBeenCalled();
    fs.writeFileSync(file, JSON.stringify([{ ...item, number: 18 }]));
    await expect(broker.decide("laptop", id, phone, true, 2)).rejects.toThrow(/changed/);
    expect(run).not.toHaveBeenCalled();
    fs.writeFileSync(file, JSON.stringify([item]));
    const first = broker.decide("laptop", id, phone, true, 3);
    await expect(broker.decide("laptop", id, phone, true, 3)).rejects.toThrow(/pending/);
    expect((await first)?.state).toBe("completed");
    expect(broker.request("laptop", "check", id, 4)?.result).toBe("PR 17 open");
    expect(run).toHaveBeenCalledExactlyOnceWith(item);
    expect(JSON.stringify(broker.recent("laptop"))).not.toContain(item.repo);
  } finally { db.close(); }
});

it("never runs denied, expired or revoked requests and treats lost results as uncertain", async () => {
  const db = new DatabaseSync(":memory:");
  const run = vi.fn(async () => { throw new Error("confidential diagnostics"); });
  const broker = new HubActions(db, catalog(), run);
  const phone = randomUUID();
  try {
    for (const reason of ["denied","expired","revoked","uncertain"]) {
      const id = randomUUID();
      broker.request("laptop", "check", id, 1);
      if (reason === "revoked") broker.revoke("laptop");
      if (reason === "expired") broker.recent("laptop", 300001);
      if (reason === "denied" || reason === "uncertain") await broker.decide("laptop", id, phone, reason !== "denied", 2);
      await expect(broker.decide("laptop", id, phone, true, 3)).rejects.toThrow();
      expect(broker.status("laptop", id)?.state).toBe(reason);
    }
    expect(run).toHaveBeenCalledOnce();
    expect(JSON.stringify(broker.recent("laptop"))).not.toContain("confidential");
  } finally { db.close(); }
});

it("requires a separate phone grant for the correct machine", async () => {
  const store = new HubStore(":memory:", catalog());
  const token = store.enroll("laptop"), other = store.enroll("cpu");
  const phone = randomUUID(), id = randomUUID();
  try {
    store.grant(phone, "cpu");
    expect(() => store.requestAction(other, "laptop", "check", id)).toThrow();
    expect(store.requestAction(token, "laptop", "check", id)?.state).toBe("pending");
    expect(() => store.decideAction(phone, "laptop", id, false)).toThrow();
    expect(store.view(phone)[0]?.actions).toEqual([]);
    store.grant(phone, "laptop");
    expect((await store.decideAction(phone, "laptop", id, false))?.state).toBe("denied");
  } finally { store.close(); }
});

it("rejects ambiguous actions, unsafe browser targets, arbitrary programs and exposed files", () => {
  const file = catalog();
  for (const list of [[item, item], [{ ...item, kind: "exec" }], [{ ...item, repo: "bad; rm" }],
    ...["file:///etc/passwd","https://user:pass@example.org","https://example.org?token=secret"]
      .map(url => [{ ...item, kind: "browser.open", url }])]) {
    fs.writeFileSync(file, JSON.stringify(list));
    expect(() => configuredAction("laptop", "check", file)).toThrow();
  }
  fs.chmodSync(file, 0o644);
  expect(() => configuredAction("laptop", "check", file)).toThrow(/Private/);
});

it("submits exactly the pinned bytes to a fake scheduler and rejects changed files", async () => {
  const root = dir();
  const script = path.join(root, "job.sh"), log = path.join(root, "submitted");
  const blob = Buffer.alloc(32, 7).toString("base64");
  const cluster = { alias: "fixture", fingerprint: computeSshKeySha256Fingerprint(blob)! };
  const opts = { sshBin: path.join(root, "ssh"), sshKeygenBin: path.join(root, "lookup"), sshControlDir: path.join(root, "ctl") };
  fs.writeFileSync(opts.sshKeygenBin, `#!/bin/sh\necho "fixture ssh-ed25519 ${blob}"\n`, { mode: 0o700 });
  fs.writeFileSync(opts.sshBin, `#!/bin/sh
if [ "$1" = "-G" ]; then echo 'hostname fixture'; exit 0; fi
for last do :; done
export PATH="${root}:/usr/bin:/bin"
export TMPDIR="${root}"
exec /bin/sh -c "$last"
`, { mode: 0o700 });
  fs.writeFileSync(path.join(root, "sbatch"), `#!/bin/sh\ncat >> '${log}'\necho "422;fixture"\n`, { mode: 0o700 });
  fs.writeFileSync(path.join(root, "sha256sum"), `#!/bin/sh\nexec shasum -a 256 -c -s -\n`, { mode: 0o700 });
  const text = "#!/bin/sh\necho test\n";
  const digest = createHash("sha256").update(text).digest("hex");
  const signal = new AbortController().signal;
  fs.writeFileSync(script, text);
  await expect(submitPinnedBatch(cluster, script, digest, signal, opts)).resolves.toBe("422");
  fs.writeFileSync(script, "unexpected");
  await expect(submitPinnedBatch(cluster, script, digest, signal, opts)).rejects.toThrow();
  await expect(submitPinnedBatch(cluster, script + ";echo", digest, signal, opts)).rejects.toThrow();
  expect(fs.readFileSync(log, "utf8")).toBe(text);
});
