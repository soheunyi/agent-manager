import { afterEach, expect, it, vi } from "vitest";
import { Registry } from "../server/registry.ts";
import { initializeMainExceptions, mainException, type ExceptionItem } from "../server/mainExceptions.ts";
import { view } from "./helpers.ts";

const registries: Registry[] = [];
afterEach(() => { for (const r of registries.splice(0)) r.close(); });
const blocked = { kind: "blocked", id: "attempt.one" } as const;
function setup(source: "codex-app" | "claude-app" | "agy-app" = "codex-app") {
  const registry = new Registry(":memory:");
  registries.push(registry);
  const db = registry.getDatabase();
  initializeMainExceptions(db);
  const main = view({ source, key: source + ":first", kind: source.split("-")[0]!, app: { id: "first", model: null } });
  main.id = registry.reconcile([main], 10, true).get(main.key)!.id;
  const ws = registry.createWorkstream("w", main.id).id;
  const permits = vi.fn(() => true);
  const ctx = { registry, agents: [main], parentOf: new Map(), now: () => 100,
    prompt: vi.fn(), sendCodexDirect: vi.fn(), queueCodexNotice: vi.fn(async () => {}),
    sendClaudeNotice: vi.fn(async () => "cli"), isCodexTurnInProgress: vi.fn(() => false) };
  const call = (item: ExceptionItem = blocked) => mainException(ctx, { workstream: ws, permits }, item);
  return { registry, main, ws, permits, ctx, call, db };
}

it("atomically queues once under overlapping observers and after a lost wake", async () => {
  const h = setup();
  h.ctx.queueCodexNotice.mockRejectedValueOnce(Error());
  const [a,b] = await Promise.all([h.call(), h.call()]);
  expect(a).toMatchObject({ status: "recorded", wake: "unconfirmed" });
  expect(b).toEqual({ status: "recorded", id: a.id });
  expect(await h.call()).toEqual(b);
  expect(h.registry.messagesTo(h.main.id)).toHaveLength(1);
  expect(h.registry.inbox(h.main.id)).toHaveLength(1);
  expect(h.ctx.queueCodexNotice).toHaveBeenCalledExactlyOnceWith("first", a.id);
  expect(h.ctx.sendCodexDirect).not.toHaveBeenCalled();
  expect(h.ctx.prompt).not.toHaveBeenCalled();
});

it("rolls back both key and inbox on failed storage and allows one later attempt", async () => {
  const h = setup();
  h.db.exec("CREATE TRIGGER fail BEFORE INSERT ON main_exceptions BEGIN SELECT RAISE(ABORT,'fault'); END");
  await expect(h.call()).rejects.toThrow("fault");
  expect(h.registry.messagesTo(h.main.id)).toHaveLength(0);
  expect(h.ctx.queueCodexNotice).not.toHaveBeenCalled();
  h.db.exec("DROP TRIGGER fail");
  expect((await h.call()).status).toBe("recorded");
});

it("keeps PR decisions separate per kind and exact head without releasing or merging", async () => {
  const h = setup("claude-app");
  const item = { kind: "review-dispute", pr: 2, head: "a".repeat(40) } as const;
  await h.call(item);
  await h.call(item);
  await h.call({ ...item, head: "b".repeat(40) });
  await h.call({ ...item, kind: "merge-request" });
  await h.call({ ...item, kind: "deployment-request" });
  expect(h.ctx.sendClaudeNotice).toHaveBeenCalledTimes(4);
  expect(h.registry.inbox(h.main.id)).toHaveLength(4);
  await expect(h.call({ ...item, head: "latest" })).rejects.toThrow();
  await expect(h.call({ ...blocked, id: "extra\ninstructions" })).rejects.toThrow();
});

it("refuses disabled, stale, remote and ambiguous bindings", async () => {
  const h = setup();
  h.permits.mockReturnValueOnce(false);
  expect((await h.call()).status).toBe("held");
  h.main.app!.id = "forged";
  expect((await h.call()).status).toBe("held");
  h.main.app!.id = "first";
  h.main.key = "machine:remote";
  expect((await h.call()).status).toBe("held");
  h.main.key = "codex-app:first";
  h.ctx.agents.push(h.main);
  expect((await h.call()).status).toBe("held");
  expect(h.registry.messagesTo(h.main.id)).toHaveLength(0);
});

it("rechecks Main before waking and leaves an inbox copy if the binding changes", async () => {
  const h = setup();
  h.ctx.isCodexTurnInProgress.mockImplementation(() => { h.permits.mockReturnValue(false); return false; });
  expect(await h.call()).toMatchObject({ status: "recorded", wake: "unconfirmed" });
  expect(h.ctx.queueCodexNotice).not.toHaveBeenCalled();
  expect(h.registry.inbox(h.main.id)).toHaveLength(1);
});

it("keeps an inbox notice when the app has no wake transport", async () => {
  const h = setup("agy-app");
  expect(await h.call()).toMatchObject({ status: "recorded", wake: "inbox" });
  expect(h.ctx.queueCodexNotice).not.toHaveBeenCalled();
  expect(h.ctx.sendClaudeNotice).not.toHaveBeenCalled();
});

it("preserves one exception across a complete registry reopen", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(join(tmpdir(), "local-exception-"));
  const path = join(dir, "fixture.db");
  const h = setup();
  const send = vi.fn(async () => {});
  let db = new Registry(path);
  try {
    const main = { ...h.main, id: "" };
    main.id = db.reconcile([main], 10, true).get(main.key)!.id;
    const workstream = db.createWorkstream("fixture", main.id).id;
    initializeMainExceptions(db.getDatabase());
    const issue = () => mainException({ ...h.ctx, registry: db, agents: [main], queueCodexNotice: send },
      { workstream, permits: () => true }, blocked);
    const first = await issue();
    db.close();
    db = new Registry(path);
    expect(await issue()).toMatchObject({ status: "recorded", id: first.id });
    expect(db.inbox(main.id)).toHaveLength(1);
    expect(send).toHaveBeenCalledOnce();
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
