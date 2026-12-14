import { randomUUID } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { RemoteAuthority, dispatchDigest, type Grant, type Scope } from "../server/dispatch/remoteAuthority.ts";
import { RemoteExecutor } from "../server/dispatch/remoteExecutor.ts";
import { createHubControl } from "../server/hubControl.ts";
import { HubStore } from "../server/hubStore.ts";
import { Registry } from "../server/registry.ts";
import { loadPhoneProjectionConfig } from "../server/phoneServer.ts";
import { hubEnvironment } from "../scripts/hub.ts";

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close();
});
const scope = (machine = "cpu"): Scope => ({
  runner: { machine, enrollment: randomUUID(), executor: randomUUID(), herdr: randomUUID() },
  workstream: randomUUID(),
  role: "cpu",
});
function operation(s: Scope): Grant {
  return {
    ...s,
    task: {
      id: randomUUID(),
      idea: randomUUID(),
      coordinator: randomUUID(),
      coordinatorGeneration: 1,
      worktree: randomUUID(),
      generation: 2,
      revision: "a".repeat(40),
      purpose: "cpu-task",
      provider: "codex",
      brief: "Synthetic readout",
    },
  };
}
function setup() {
  const s = scope(),
    grant = operation(s),
    { runner } = s;
  const db = new DatabaseSync(":memory:");
  cleanup.push(() => db.close());
  const clock = { now: 100 };
  const approved = new Set([dispatchDigest(grant)]);
  const permit = vi.fn((_: unknown, digest: string) => approved.has(digest));
  const authority = new RemoteAuthority(db, permit, () => clock.now);
  const token = authority.enroll(s);
  const session = { ...runner, pane: "w1:p1", provider: "codex" as const, session: "fake-session" };
  const effects = { prepare: vi.fn(async (_grant: Grant) => true), start: vi.fn(async (_grant: Grant) => session) };
  const send = async (body: Record<string, unknown>) =>
    authority.exchange(token, body) as Awaited<ReturnType<Parameters<RemoteExecutor["step"]>[0]>>;
  const journal = new DatabaseSync(":memory:");
  cleanup.push(() => journal.close());
  const executor = new RemoteExecutor(journal, s);
  return { s, grant, db, authority, clock, approved, token, runner, session, effects, send, journal, executor };
}

it("exposes the route only by injection and rejects phones, legacy devices, wrong accounts and cross-machine pulls", async () => {
  const { authority, runner, token, s, grant, executor, effects } = setup();
  const host = "hub.test.ts.net",
    login = "test@example.invalid";
  const config = loadPhoneProjectionConfig(
    hubEnvironment({ BackendState: "Running", Self: { DNSName: host, Online: true } }, login),
  );
  const store = new HubStore(":memory:"),
    registry = new Registry(":memory:");
  const server = createHubControl(config, registry.phoneCredentials, store);
  cleanup.push(() => {
    server.closeAllConnections();
    server.close();
    store.close();
    registry.close();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as { port: number }).port;
  const post = (bearer: string, body: unknown, headers: Record<string, string> = {}) =>
    new Promise<{ code: number; data: any }>((resolve, reject) => {
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port,
          method: "POST",
          path: "/device/dispatch/v1",
          headers: {
            host: host + ":8443",
            "tailscale-user-login": login,
            "content-type": "application/json",
            authorization: "Bearer " + bearer,
            ...headers,
          },
        },
        (res) => {
          let text = "";
          res.on("data", (c) => (text += c));
          res.on("end", () => resolve({ code: res.statusCode!, data: JSON.parse(text) }));
        },
      );
      req.on("error", reject);
      req.end(JSON.stringify(body));
    });
  const poll = { runner, op: "poll", seq: 1 };
  expect((await post(token, poll)).code).toBe(404);
  store.dispatch = authority;
  expect((await post(store.enroll("cpu"), poll)).code).toBe(401);
  expect((await post(registry.phoneCredentials.issue({ label: "fixture" }).token, poll)).code).toBe(401);
  expect((await post(token, poll, { "tailscale-user-login": "other@example.invalid" })).code).toBe(403);
  expect((await post(token, poll, { origin: "https://" + host + ":8443" })).code).toBe(401);
  expect((await post(token, poll, { cookie: "am_phone_token=fixture" })).code).toBe(401);
  expect((await post(token, poll, { host: "bad.invalid" })).code).toBe(403);
  for (const body of [
    null,
    { ...poll, command: "unexpected" },
    { ...poll, op: "start" },
    { ...poll, runner: { ...runner, executor: randomUUID() } },
    { ...poll, runner: { ...runner, machine: "other" } },
    { ...poll, seq: -1 },
  ]) {
    expect((await post(token, body)).code).toBe(403);
  }
  const other = scope("another");
  const otherToken = authority.enroll(other);
  expect((await post(otherToken, poll)).code).toBe(403);
  const send = async (body: Record<string, unknown>) => {
    const response = await post(token, body);
    expect(response.code).toBe(200);
    return response.data;
  };
  expect(await executor.step(send, effects)).toBe("idle");
  expect((await post(token, poll)).code).toBe(403);
  authority.reserve(grant);
  const offer = await post(otherToken, { ...poll, runner: other.runner });
  expect(offer.data.offer).toBeNull();
  expect(
    (
      await post(otherToken, {
        op: "claim",
        seq: 2,
        runner: other.runner,
        id: grant.task.id,
        digest: dispatchDigest(grant),
      })
    ).code,
  ).toBe(403);
  expect(await executor.step(send, effects)).toBe("started");
  expect(effects.start).toHaveBeenCalledExactlyOnceWith(grant);
  expect(authority.status(grant.task.id)?.state).toBe("started");
  expect(authority.reserve(grant)).toBe("started");
  expect(() => authority.reserve({ ...grant, workstream: randomUUID() })).toThrow();
  expect(() => authority.reserve({ ...grant, task: { ...grant.task, brief: "changed" } })).toThrow();
  expect(s.runner.machine).toBe("cpu");
});

it("requires fresh scoped authorization through the final start and rejects changed generations", async () => {
  const { grant, executor, effects, send, authority, clock, approved } = setup();
  expect(() => authority.reserve(grant)).toThrow();
  await executor.step(send, effects);
  clock.now += 45000;
  expect(() => authority.reserve(grant)).toThrow();
  await executor.step(send, effects);
  const stale = { ...grant, task: { ...grant.task, generation: 1 } };
  expect(() => authority.reserve(stale)).toThrow();
  expect(() => authority.reserve({ ...grant, task: { ...grant.task, coordinatorGeneration: 2 } })).toThrow();
  expect(() =>
    authority.reserve({ ...grant, task: { ...grant.task, flags: ["override"] } as Grant["task"] }),
  ).toThrow();
  authority.reserve(grant);
  effects.prepare.mockImplementationOnce(async () => {
    approved.clear();
    return true;
  });
  expect(await executor.step(send, effects)).toBe("cancelled");
  expect(effects.start).not.toHaveBeenCalled();
  expect(authority.status(grant.task.id)?.state).toBe("cancelled");
});

it("keeps ambiguous claims and revoked starts reserved until explicit reconciliation", async () => {
  const { s, grant, executor, effects, send, authority, runner, approved, token, db } = setup();
  await executor.step(send, effects);
  authority.reserve(grant);
  await expect(
    executor.step(async (body) => {
      const result = await send(body);
      if (body.op === "claim") throw Error("lost claim");
      return result;
    }, effects),
  ).rejects.toThrow("lost claim");
  expect(await executor.step(send, effects)).toBe("idle");
  expect(effects.start).not.toHaveBeenCalled();
  expect(JSON.stringify(db.prepare("SELECT * FROM dispatch_operations").all())).not.toContain(grant.task.brief);
  expect(JSON.stringify(db.prepare("SELECT * FROM dispatch_runners").all())).not.toContain(token);
  authority.revoke(runner);
  expect(authority.status(grant.task.id)?.state).toBe("uncertain");
  await expect(executor.step(send, effects)).rejects.toThrow();
  const replacement = { ...s, runner: { ...runner, enrollment: randomUUID() } };
  const nextToken = authority.enroll(replacement);
  const next = { ...grant, ...replacement, task: { ...grant.task, id: randomUUID() } };
  approved.add(dispatchDigest(next));
  authority.exchange(nextToken, { runner: replacement.runner, op: "poll", seq: 1 });
  expect(() => authority.reserve(next)).toThrow();
  expect(() => authority.resolve(grant.task.id, dispatchDigest(grant), "cancel-before-claim")).toThrow();
  authority.resolve(grant.task.id, dispatchDigest(grant), "confirmed-stopped");
  expect(authority.reserve(next)).toBe("reserved");
});

it("retries only a persisted receipt after losing a response, including across both process restarts", async () => {
  const root = mkdtempSync(join(tmpdir(), "dispatch-log-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const files = [join(root, "hub.db"), join(root, "device.db")] as const;
  let db = new DatabaseSync(files[0]),
    device = new DatabaseSync(files[1]);
  cleanup.push(() => {
    db.close();
    device.close();
  });
  const { s, grant, effects } = setup();
  let service = new RemoteAuthority(db, (_, digest) => digest === dispatchDigest(grant));
  const token = service.enroll(s);
  let executor = new RemoteExecutor(device, s);
  const send = async (body: Record<string, unknown>) =>
    service.exchange(token, body) as Awaited<ReturnType<Parameters<RemoteExecutor["step"]>[0]>>;
  await executor.step(send, effects);
  service.reserve(grant);
  await expect(
    executor.step(async (body) => {
      const result = await send(body);
      if (body.op === "report") throw Error("lost acknowledgment");
      return result;
    }, effects),
  ).rejects.toThrow("lost acknowledgment");
  db.close();
  device.close();
  db = new DatabaseSync(files[0]);
  device = new DatabaseSync(files[1]);
  service = new RemoteAuthority(db, () => false);
  executor = new RemoteExecutor(device, s);
  expect(await executor.step(send, effects)).toBe("reported");
  expect(await executor.step(send, effects)).toBe("idle");
  expect(effects.start).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(device.prepare("SELECT * FROM dispatch_journal").all())).not.toContain(grant.task.brief);
});

it.each(["failed", "wrong-session", "refused"])(
  "holds uncertain start outcomes and handles pre-effect refusal: %s",
  async (mode) => {
    const { grant, executor, effects, send, authority, session } = setup();
    await executor.step(send, effects);
    authority.reserve(grant);
    if (mode === "failed") effects.start.mockRejectedValueOnce(Error("ambiguous"));
    if (mode === "wrong-session") effects.start.mockResolvedValueOnce({ ...session, executor: randomUUID() });
    if (mode === "refused") effects.prepare.mockResolvedValueOnce(false);
    const expected = mode === "refused" ? "rejected" : "uncertain";
    expect(await executor.step(send, effects)).toBe(expected);
    expect(authority.status(grant.task.id)?.state).toBe(expected);
    expect(await executor.step(send, effects)).toBe("idle");
    expect(effects.start).toHaveBeenCalledTimes(mode === "refused" ? 0 : 1);
  },
);

it("allows only an explicit emergency transfer on a hub and rejects cluster roles", () => {
  const { authority } = setup();
  const hub: Scope = { ...scope("home"), role: "hub" };
  expect(() => authority.enroll({ ...hub, role: "cluster" as never })).toThrow();
  const grant = operation(hub);
  expect(() => dispatchDigest(grant)).toThrow();
  grant.task.purpose = "emergency-relay";
  expect(() => dispatchDigest(grant)).toThrow();
  grant.task.transferId = randomUUID();
  expect(dispatchDigest(grant)).toMatch(/^[a-f0-9]{64}$/);
});
