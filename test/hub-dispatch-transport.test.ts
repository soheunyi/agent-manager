import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, RequestListener } from "node:http";
import https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { hubEnvironment } from "../scripts/hub.ts";
import { dispatchDigest, RemoteAuthority, type Grant, type Scope } from "../server/dispatch/remoteAuthority.ts";
import { RemoteExecutor } from "../server/dispatch/remoteExecutor.ts";
import { dispatchTransport } from "../server/dispatch/remoteTransport.ts";
import { createHubControl } from "../server/hubControl.ts";
import { HubStore } from "../server/hubStore.ts";
import { loadPhoneProjectionConfig } from "../server/phoneServer.ts";
import { Registry } from "../server/registry.ts";

const host = "hub.fixture.ts.net",
  login = "synthetic@example.invalid";
const runner = { machine: "cpu", enrollment: randomUUID(), executor: randomUUID(), herdr: randomUUID() };
const scope: Scope = { runner, workstream: randomUUID(), role: "cpu" };
const credential = "amr_" + "f".repeat(64);
const poll = { runner, op: "poll", seq: 1 };
const cleanup: (() => void)[] = [];
let cert: Buffer, key: Buffer;

beforeAll(() => {
  const root = mkdtempSync(join(tmpdir(), "am-dispatch-tls-"));
  try {
    writeFileSync(
      join(root, "tls.cnf"),
      [
        "[req]",
        "distinguished_name=dn",
        "prompt=no",
        "x509_extensions=ext",
        "[dn]",
        "CN=" + host,
        "[ext]",
        "subjectAltName=DNS:" + host,
        "basicConstraints=CA:TRUE",
      ].join("\n"),
    );
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-days",
        "1",
        "-config",
        "tls.cnf",
        "-keyout",
        "key.pem",
        "-out",
        "cert.pem",
      ],
      { cwd: root, stdio: "pipe" },
    );
    cert = readFileSync(join(root, "cert.pem"));
    key = readFileSync(join(root, "key.pem"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const close of cleanup.splice(0).reverse()) close();
});

async function fixture(listener: RequestListener) {
  const server = https.createServer({ key, cert }, listener);
  cleanup.push(() => {
    server.closeAllConnections();
    server.close();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as { port: number }).port;
  const send = https.request;
  const calls: https.RequestOptions[] = [];
  // Only the test substitutes a loopback socket and its ephemeral trust root.
  vi.spyOn(https, "request").mockImplementation(((
    options: https.RequestOptions,
    callback: (res: IncomingMessage) => void,
  ) => {
    calls.push(options);
    return send(
      { ...options, hostname: "127.0.0.1", port, ca: cert, headers: { ...options.headers, host: host + ":8443" } },
      callback,
    );
  }) as typeof https.request);
  return calls;
}

it("completes a fake dispatch through the control listener and recovers a lost receipt without restarting", async () => {
  const db = new DatabaseSync(":memory:"),
    journal = new DatabaseSync(":memory:");
  const registry = new Registry(":memory:"),
    store = new HubStore(":memory:");
  cleanup.push(() => {
    store.close();
    registry.close();
    journal.close();
    db.close();
  });
  const config = loadPhoneProjectionConfig(
    hubEnvironment({ BackendState: "Running", Self: { DNSName: host, Online: true } }, login),
  );
  const control = createHubControl(config, registry.phoneCredentials, store);
  const grant: Grant = {
    ...scope,
    task: {
      id: randomUUID(),
      idea: randomUUID(),
      worktree: randomUUID(),
      generation: 1,
      revision: "a".repeat(40),
      coordinator: randomUUID(),
      coordinatorGeneration: 1,
      purpose: "cpu-task",
      provider: "codex",
      brief: "Fixture only",
    },
  };
  const digest = dispatchDigest(grant);
  const authority = new RemoteAuthority(db, (_, hash) => hash === digest);
  const token = authority.enroll(scope);
  let drop = true;
  const calls = await fixture((req, res) => {
    req.headers["tailscale-user-login"] = login;
    control.emit("request", req, res);
  });
  const exchange = vi.spyOn(authority, "exchange").mockImplementation(function (token, body) {
    const result = RemoteAuthority.prototype.exchange.call(authority, token, body);
    if ("ack" in result && drop) {
      drop = false;
      throw Error("acknowledgment lost after commit");
    }
    return result;
  });
  const call = dispatchTransport(host, token, runner);
  const effects = {
    prepare: vi.fn(async () => true),
    start: vi.fn(async () => ({ ...runner, pane: "w1:p2", provider: "codex" as const, session: "synthetic" })),
  };
  const executor = new RemoteExecutor(journal, scope);
  await expect(executor.step(call, effects)).rejects.toThrow("not confirmed");
  expect(exchange).not.toHaveBeenCalled();
  store.dispatch = authority;
  expect(await executor.step(call, effects)).toBe("idle");
  authority.reserve(grant);
  await expect(executor.step(call, effects)).rejects.toThrow("not confirmed");
  expect(authority.status(grant.task.id)?.state).toBe("started");
  expect(await new RemoteExecutor(journal, scope).step(call, effects)).toBe("reported");
  expect(effects.start).toHaveBeenCalledTimes(1);
  expect(exchange.mock.calls.map(([, body]) => (body as { op: string }).op)).toEqual([
    "poll",
    "poll",
    "claim",
    "begin",
    "report",
    "report",
  ]);
  expect(calls).toHaveLength(7);
  for (const options of calls) {
    expect(options).toMatchObject({
      hostname: host,
      servername: host,
      port: 8443,
      method: "POST",
      path: "/device/dispatch/v1",
      rejectUnauthorized: true,
      agent: false,
    });
    expect(options.headers).toEqual({ "content-type": "application/json", authorization: "Bearer " + token });
    expect(options.signal).toBeInstanceOf(AbortSignal);
  }
});

it("rejects another TLS identity, redirects, malformed and oversized replies without leaking server text", async () => {
  const outcomes = [
    { code: 307, body: "private text" },
    { code: 403, body: credential },
    { code: 200, body: "x".repeat(65537) },
    { code: 200, body: "{" },
    { code: 200, body: '{"seq":2,"offer":null}' },
    { code: 200, body: '{"seq":1,"begin":null}' },
    { code: 200, body: '{"seq":1,"offer":null,"extra":"private text"}' },
    { code: 200, body: '{"seq":1,"offer":null}', type: "text/html" },
  ];
  let received = 0;
  const calls = await fixture((_req, res) => {
    const next = outcomes[received++]!;
    res.writeHead(next.code, {
      "content-type": next.type ?? "application/json",
      location: "https://other.fixture.ts.net/",
    });
    res.end(next.body);
  });
  const error = "Dispatch exchange not confirmed. Check the operation before retrying.";
  await expect(dispatchTransport("other.fixture.ts.net", credential, runner)(poll)).rejects.toThrowError(
    new Error(error),
  );
  expect(received).toBe(0);
  const call = dispatchTransport(host, credential, runner);
  for (const _ of outcomes) await expect(call(poll)).rejects.toThrowError(new Error(error));
  expect(received).toBe(outcomes.length);
  expect(calls).toHaveLength(outcomes.length + 1);
});

it("rejects arbitrary addresses, ordinary credentials, foreign identities and extra payloads before I/O", async () => {
  const network = vi.spyOn(https, "request").mockImplementation(() => {
    throw Error("unexpected request");
  });
  for (const wrong of [
    "localhost",
    "host.com",
    "user@" + host,
    host + ":443",
    host + "/path",
    host + "?debug",
    "-x.a.ts.net",
  ]) {
    expect(() => dispatchTransport(wrong, credential, runner)).toThrow();
  }
  for (const wrong of ["amd_" + "a".repeat(64), "phone", credential + " "]) {
    expect(() => dispatchTransport(host, wrong, runner)).toThrow();
  }
  const call = dispatchTransport(host, credential, runner);
  for (const invalid of [
    { ...poll, runner: { ...runner, executor: randomUUID() } },
    { ...poll, op: "start" },
    { ...poll, seq: 0 },
    { ...poll, brief: "private" },
    { ...poll, runner: { ...runner, path: "/tmp" } },
    { ...poll, op: "report", id: randomUUID(), digest: "b".repeat(64), outcome: { result: "rejected", extra: "text" } },
  ])
    await expect(call(invalid)).rejects.toThrow("not confirmed");
  expect(network).not.toHaveBeenCalled();
});

it("aborts a stalled response body without retrying or returning partial data", async () => {
  const abort = new AbortController();
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(abort.signal);
  const calls = await fixture((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.write('{"seq":1,"offer":null}', () => abort.abort());
  });
  await expect(dispatchTransport(host, credential, runner)(poll)).rejects.toThrow("not confirmed");
  expect(timeout).toHaveBeenCalledWith(10000);
  expect(calls).toHaveLength(1);
});

it("rejects a substituted grant, start authorization and receipt even on an authenticated connection", async () => {
  const id = randomUUID();
  const grant: Grant = {
    ...scope,
    task: {
      id,
      idea: randomUUID(),
      worktree: randomUUID(),
      generation: 0,
      revision: "a".repeat(40),
      coordinator: randomUUID(),
      coordinatorGeneration: 1,
      purpose: "cpu-task",
      provider: "codex",
      brief: "Approved",
    },
  };
  const digest = dispatchDigest(grant);
  grant.task.brief = "Different";
  const replies = [
    { seq: 1, grant },
    { seq: 2, begin: randomUUID() },
    { seq: 3, ack: randomUUID() },
  ];
  const calls = await fixture((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(replies.shift()));
  });
  const call = dispatchTransport(host, credential, runner);
  const task = { runner, id, digest };
  await expect(call({ ...task, seq: 1, op: "claim" })).rejects.toThrow("not confirmed");
  await expect(call({ ...task, seq: 2, op: "begin" })).rejects.toThrow("not confirmed");
  await expect(call({ ...task, seq: 3, op: "report", outcome: { result: "uncertain" } })).rejects.toThrow(
    "not confirmed",
  );
  expect(calls).toHaveLength(3);
});
