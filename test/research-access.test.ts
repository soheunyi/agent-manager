import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { hubEnvironment } from "../scripts/hub.ts";
import { createHubControl } from "../server/hubControl.ts";
import { HubStore } from "../server/hubStore.ts";
import { loadPhoneProjectionConfig } from "../server/phoneServer.ts";
import { Registry } from "../server/registry.ts";
import { PhoneCredentialStore } from "../server/phoneCredentials.ts";
import { ResearchGrants, researchGate, researchOwner, type ResearchCall, type ResearchPermit, type ResearchScope, type ResearchSources } from "../server/researchAccess.ts";

// Everything here is invented: the people, the phones, the projects and the host.
const user = "owner@example.org";
const host = "hub.example.ts.net";
const origin = `https://${host}:8443`;
const config = loadPhoneProjectionConfig(hubEnvironment({ BackendState: "Running", Self: { Online: true, DNSName: host } }, user));
const tides = randomUUID();
const birds = randomUUID();

const cleanup: (() => void)[] = [];
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn(); });

function folder() {
  const dir = mkdtempSync(path.join(tmpdir(), "atlas-access-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function open(file: string) {
  const grants = new ResearchGrants(file);
  cleanup.push(() => { try { grants.close(); } catch { /* The test closed it. */ } });
  return grants;
}
function setup() {
  const dir = folder();
  const registryFile = path.join(dir, "registry.db");
  const registry = new Registry(registryFile, { cacheFile: ":memory:" });
  cleanup.push(() => registry.close());
  const phones = registry.phoneCredentials;
  const one = phones.issue({ label: "first phone" });
  const two = phones.issue({ label: "second phone" });
  const file = path.join(dir, "research-grants.db");
  const grants = open(file);
  /** The projects that the Hub has now, and since when. */
  const projects = new Map<string, string>([[tides, "first"], [birds, "first"]]);
  const sources: ResearchSources = { grants, registry: registry.getDatabase(), projectEpoch: (id) => projects.get(id) ?? null };
  return { dir, registry, registryFile, phones, one, two, file, grants, projects, sources, owner: researchOwner(sources, () => 1_000), gate: researchGate(config, origin, sources) };
}
/** A second connection, as of another process, that does not wait. */
function otherRegistry(file: string) {
  const db = new DatabaseSync(file);
  cleanup.push(() => db.close());
  return db;
}
/** A real second process. It can use `grantsFile`, `registryFile` and `phone`, and it runs until it ends by itself. */
function child(code: string, args: string[]) {
  const url = (file: string) => JSON.stringify(new URL(`../server/${file}`, import.meta.url).href);
  const script = `import { DatabaseSync } from "node:sqlite";
    const { ResearchGrants } = await import(${url("researchAccess.ts")});
    const { PhoneCredentialStore } = await import(${url("phoneCredentials.ts")});
    const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    const [grantsFile, registryFile, phone] = process.argv.slice(1);
    ${code}`;
  return [process.execPath, ["--input-type=module", "-e", script, ...args]] as const;
}
/** Starts the second process, waits until it says "ready", and gives all that it prints. */
async function ready(code: string, args: string[]) {
  const [node, argv] = child(code, args);
  const running = spawn(node, argv, { stdio: ["ignore", "pipe", "inherit"] });
  cleanup.push(() => { running.kill(); });
  let output = "";
  const ended = once(running, "close");
  await new Promise<void>((resolve, reject) => {
    running.stdout.setEncoding("utf8").on("data", (text) => { output += text; if (output.includes("ready")) resolve(); });
    void ended.then(() => reject(new Error("The second process ended early")));
  });
  return async () => { await ended; return output; };
}
const call = (token: string | null, headers: http.IncomingHttpHeaders = {}, remoteAddress: string | undefined = "127.0.0.1"): ResearchCall => ({
  headers: {
    host: `${host}:8443`, "tailscale-user-login": user, origin, "x-am-research": "1",
    ...(token && { cookie: `am_phone_token=${token}` }), ...headers,
  },
  remoteAddress,
});
type Gate = ReturnType<typeof researchGate>;
const ask = (gate: Gate, who: ResearchCall, project: string, scope: ResearchScope) => {
  const result = gate.enter(who, { project, scope }, () => "done");
  return result.ok ? result.value : result.reason;
};

describe("a grant", () => {
  it("counts only for its phone, its project and its scope", () => {
    const { gate, owner, one, two } = setup();
    owner.grant(one.credential.id, tides, "assistant");
    owner.grant(two.credential.id, birds, "read");
    const answers = [one, two].flatMap((phone) => [tides, birds].flatMap((project) =>
      (["read", "assistant"] as const).map((scope) => ask(gate, call(phone.token), project, scope))));
    expect(answers).toEqual(["done", "done", "grant", "grant", "grant", "grant", "done", "grant"]);
    expect(gate.projects(call(one.token))).toEqual({ ok: true, value: [tides] });
    expect(gate.projects(call(two.token))).toEqual({ ok: true, value: [birds] });
  });

  it("is needed: a valid phone alone gets nothing, and cannot tell an unknown project from a closed one", () => {
    const { gate, one } = setup();
    let ran = false;
    for (const project of [tides, randomUUID(), "", "%"]) {
      expect(gate.enter(call(one.token), { project, scope: "read" }, () => { ran = true; })).toEqual({ ok: false, status: 403, reason: "grant" });
    }
    expect(gate.projects(call(one.token))).toEqual({ ok: true, value: [] });
    expect(ran).toBe(false);
  });

  it("goes only to an active phone and a known project, with a known scope", () => {
    const { owner, phones, one, two } = setup();
    phones.revoke(two.credential.id);
    for (const [phone, project, scope] of [
      [two.credential.id, tides, "read"], [randomUUID(), tides, "read"], [one.token, tides, "read"], ["", tides, "read"],
      [one.credential.id, randomUUID(), "read"], [one.credential.id, "*", "read"],
      [one.credential.id, tides, "owner"], [one.credential.id, tides, undefined],
    ]) expect(() => owner.grant(phone!, project!, scope as ResearchScope)).toThrow();
    expect(owner.list()).toEqual([]);
  });

  it("keeps its ID when it is given again, and gets a new one with another scope", () => {
    const { owner, one } = setup();
    const first = owner.grant(one.credential.id, tides, "read");
    expect(owner.grant(one.credential.id, tides, "read")).toEqual(first);
    const second = owner.grant(one.credential.id, tides, "assistant");
    expect(second.id).not.toBe(first.id);
    expect(owner.list()).toEqual([second]);
  });
});

describe("the caller", () => {
  it.each<[string, http.IncomingHttpHeaders, string | undefined, string]>([
    ["another person", { "tailscale-user-login": "other@example.org" }, "127.0.0.1", "proxy"],
    ["no person", { "tailscale-user-login": undefined }, "127.0.0.1", "proxy"],
    ["two names in one header", { "tailscale-user-login": `${user}, other@example.org` }, "127.0.0.1", "proxy"],
    ["a request that did not come through the proxy", {}, "100.64.0.7", "proxy"],
    ["an unknown socket", {}, "", "proxy"],
    ["the read-only port", { host }, "127.0.0.1", "proxy"],
    ["another host", { host: "evil.invalid" }, "127.0.0.1", "proxy"],
    ["a page of another port", { origin: `https://${host}` }, "127.0.0.1", "origin"],
    ["an opaque page", { origin: "null" }, "127.0.0.1", "origin"],
  ])("is refused before the credential is used: %s", (_, headers, address, reason) => {
    const { gate, owner, phones, one } = setup();
    owner.grant(one.credential.id, tides, "assistant");
    const who = call(one.token, headers, address);
    expect(ask(gate, who, tides, "read")).toBe(reason);
    expect(ask(gate, who, tides, "assistant")).toBe(reason);
    expect(gate.projects(who)).toEqual({ ok: false, status: 403, reason });
    expect(phones.get(one.credential.id)!.lastUsedAt).toBeNull();
  });

  it("needs proof of the page for an assistant action, and not for reading", () => {
    const { gate, owner, one } = setup();
    owner.grant(one.credential.id, tides, "assistant");
    for (const headers of [{ origin: undefined }, { "x-am-research": undefined }, { "x-am-research": undefined, "x-am-control": "1" }]) {
      expect(ask(gate, call(one.token, headers), tides, "read")).toBe("done");
      expect(ask(gate, call(one.token, headers), tides, "assistant")).toBe("origin");
    }
  });

  it("is never a machine, the desktop or what the request says about itself", () => {
    const { gate, owner, one, two } = setup();
    owner.grant(one.credential.id, tides, "assistant");
    const hub = new HubStore(":memory:");
    cleanup.push(() => hub.close());
    const device = hub.enroll("laptop");
    for (const token of [null, "", device, "0a1b".repeat(16), one.credential.id, "amr_" + "0a1b".repeat(16)]) {
      expect(gate.enter(call(token), { project: tides, scope: "read" }, () => 1)).toEqual({ ok: false, status: 401, reason: "credential" });
      if (token) expect(ask(gate, call(null, { authorization: `Bearer ${token}` }), tides, "read")).toBe("credential");
    }
    // A valid phone without this grant, with claims where a careless route could put them.
    const claims = { role: "owner", phone: one.credential.id, scope: "assistant", grant: owner.list()[0]!.id };
    const who = { ...call(two.token, { "x-am-role": "owner", "x-am-phone": one.credential.id }), ...claims, body: claims };
    expect(ask(gate, who, tides, "read")).toBe("grant");
    expect(gate.enter(who, { project: tides, scope: "read", ...{ role: "owner", phone: one.credential.id } }, () => 1)).toMatchObject({ ok: false });
    expect(() => gate.enter(call(one.token), { project: tides, scope: "owner" as ResearchScope }, () => 1)).toThrow();
  });
});

describe("a revocation", () => {
  it("counts at once, also from another process, for a request and for work that waits", () => {
    const { gate, owner, one, file } = setup();
    owner.grant(one.credential.id, tides, "assistant");
    owner.grant(one.credential.id, birds, "read");
    let permit: ResearchPermit | undefined;
    gate.enter(call(one.token), { project: tides, scope: "assistant" }, (p) => { permit = p; });
    expect(gate.resume(permit!, () => "started")).toEqual({ ok: true, value: "started" });

    const [node, argv] = child("const g = new ResearchGrants(grantsFile); console.log(g.remove(phone, process.argv[4])); g.close();", [file, "", one.credential.id, tides]);
    expect(execFileSync(node, argv, { encoding: "utf8" }).trim()).toBe("1");
    expect(ask(gate, call(one.token), tides, "read")).toBe("grant");
    expect(gate.resume(permit!, () => "started")).toEqual({ ok: false, status: 403, reason: "grant" });
    expect(ask(gate, call(one.token), birds, "read")).toBe("done");

    // A later grant is for later requests only.
    owner.grant(one.credential.id, tides, "assistant");
    expect(ask(gate, call(one.token), tides, "assistant")).toBe("done");
    expect(gate.resume(permit!, () => "started")).toMatchObject({ ok: false });
    expect(owner.revoke(one.credential.id)).toBe(2);
    expect(owner.revoke(one.credential.id)).toBe(0);
  });

  it("of the phone credential ends everything of this phone and nothing of the other", () => {
    const { gate, owner, phones, one, two } = setup();
    for (const phone of [one, two]) owner.grant(phone.credential.id, tides, "assistant");
    let permit: ResearchPermit | undefined;
    gate.enter(call(one.token), { project: tides, scope: "read" }, (p) => { permit = p; });
    phones.revoke(one.credential.id);
    expect(ask(gate, call(one.token), tides, "read")).toBe("credential");
    expect(gate.resume(permit!, () => 1)).toMatchObject({ ok: false, reason: "grant" });
    expect(ask(gate, call(two.token), tides, "assistant")).toBe("done");
    // A new credential of the same phone starts with nothing.
    expect(ask(gate, call(phones.issue({ label: "first phone" }).token), tides, "read")).toBe("grant");
  });

  it("to a smaller scope ends assistant work", () => {
    const { gate, owner, one } = setup();
    owner.grant(one.credential.id, tides, "assistant");
    let permit: ResearchPermit | undefined;
    gate.enter(call(one.token), { project: tides, scope: "assistant" }, (p) => { permit = p; });
    const smaller = owner.grant(one.credential.id, tides, "read");
    expect(gate.resume(permit!, () => 1)).toMatchObject({ ok: false });
    // A permit never allows more than its grant, whatever was stored.
    expect(gate.resume({ ...permit!, grant: smaller.id }, () => 1)).toMatchObject({ ok: false });
    expect(ask(gate, call(one.token), tides, "assistant")).toBe("grant");
    expect(ask(gate, call(one.token), tides, "read")).toBe("done");
  });

  it("cannot come between the check and the work", () => {
    const { gate, owner, one, file, registryFile } = setup();
    owner.grant(one.credential.id, tides, "assistant");
    const other = open(file);
    const result = gate.enter(call(one.token), { project: tides, scope: "assistant" }, () => {
      expect(() => other.remove(one.credential.id, tides)).toThrow(/locked/);
      expect(() => new PhoneCredentialStore(otherRegistry(registryFile)).revoke(one.credential.id)).toThrow(/locked/);
      return "stored";
    });
    expect(result).toEqual({ ok: true, value: "stored" });
    expect(other.remove(one.credential.id, tides)).toBe(1);
  });

  it("of the phone counts for a request that was already waiting", async () => {
    const { gate, owner, one, file, registryFile } = setup();
    owner.grant(one.credential.id, tides, "assistant");
    let permit: ResearchPermit | undefined;
    const need = { project: tides, scope: "assistant" } as const;
    gate.enter(call(one.token), need, (p) => { permit = p; });
    const output = await ready(`
      const db = new DatabaseSync(registryFile);
      db.exec("BEGIN IMMEDIATE");
      new PhoneCredentialStore(db).revoke(phone);
      console.log("ready");
      sleep(400);
      db.exec("COMMIT");`, [file, registryFile, one.credential.id]);
    let ran = false;
    // The phone is still active for everyone else, and the request has to wait for the other process.
    expect(otherRegistry(registryFile).prepare("SELECT revoked_at FROM phone_credentials WHERE id=?").get(one.credential.id)).toEqual({ revoked_at: null });
    expect(gate.enter(call(one.token), need, () => { ran = true; })).toEqual({ ok: false, status: 401, reason: "credential" });
    expect(gate.resume(permit!, () => { ran = true; })).toMatchObject({ ok: false, reason: "grant" });
    expect(ran).toBe(false);
    await output();
  });

  it("of the phone cannot happen while a request waits for the grants", async () => {
    const { gate, owner, phones, one, file, registryFile } = setup();
    owner.grant(one.credential.id, tides, "assistant");
    const output = await ready(`
      const registry = new DatabaseSync(registryFile);
      const grants = new ResearchGrants(grantsFile);
      grants.locked(() => {
        console.log("ready");
        // Until the request has the registry and waits for the grants that this process holds.
        for (let i = 0; i < 400; i++) {
          try { registry.exec("BEGIN IMMEDIATE"); registry.exec("ROLLBACK"); } catch { break; }
          sleep(2);
        }
        try { new PhoneCredentialStore(registry).revoke(phone); console.log("revoked"); } catch (err) { console.log(err.message); }
      });`, [file, registryFile, one.credential.id]);
    expect(ask(gate, call(one.token), tides, "assistant")).toBe("done");
    expect(await output()).toMatch(/database is locked/);
    expect(phones.isActive(one.credential.id)).toBe(true);
  });

  it("of the phone deletes its grants, so that they do not come back with the phone", () => {
    const { gate, grants, owner, phones, registry, one, two } = setup();
    const activate = () => registry.getDatabase().prepare("UPDATE phone_credentials SET revoked_at=NULL WHERE id=?").run(one.credential.id);
    // Each of these is the first look after the revocation: another phone's request, the owner's list, the owner's change.
    for (const look of [() => gate.projects(call(two.token)), () => owner.list(), () => owner.change(() => undefined)]) {
      owner.grant(one.credential.id, tides, "assistant");
      let permit: ResearchPermit | undefined;
      gate.enter(call(one.token), { project: tides, scope: "read" }, (p) => { permit = p; });
      phones.revoke(one.credential.id);
      look();
      expect(grants.list()).toEqual([]);
      activate();
      expect(ask(gate, call(one.token), tides, "read")).toBe("grant");
      expect(gate.resume(permit!, () => 1)).toMatchObject({ ok: false });
    }
    // In one step with the revocation.
    owner.grant(one.credential.id, tides, "read");
    expect(owner.change(() => phones.revoke(one.credential.id).alreadyRevoked)).toBe(false);
    expect(grants.list()).toEqual([]);
  });

  it("is not blocked after work that failed", () => {
    const { gate, owner, phones, one, file } = setup();
    owner.grant(one.credential.id, tides, "assistant");
    expect(() => gate.enter(call(one.token), { project: tides, scope: "assistant" }, () => { throw new Error("disk full"); })).toThrow("disk full");
    expect(open(file).remove(one.credential.id)).toBe(1);
    phones.revoke(one.credential.id);
  });

  it("cannot stop async work: an async function does not start, but what another function leaves running goes on", async () => {
    const { gate, owner, one } = setup();
    owner.grant(one.credential.id, tides, "assistant");
    const need = { project: tides, scope: "assistant" } as const;
    const ran: string[] = [];
    let permit: ResearchPermit | undefined;
    gate.enter(call(one.token), need, (p) => { permit = p; });
    // @ts-expect-error The type refuses it, too.
    expect(() => gate.enter(call(one.token), need, async () => { ran.push("async"); })).toThrow(/cannot be async/);
    // @ts-expect-error
    expect(() => gate.resume(permit!, async () => { ran.push("async"); })).toThrow(/cannot be async/);
    // @ts-expect-error
    expect(() => owner.change(async () => { ran.push("async"); })).toThrow(/cannot be async/);
    expect(ran).toEqual([]);

    // This is the limit of the gate. It reports the promise, but the rest still runs, here after the revocation.
    let go = () => {};
    const gone = new Promise<void>((resolve) => { go = resolve; });
    const work = () => { ran.push("start"); return gone.then(() => { ran.push("rest"); }); };
    // @ts-expect-error
    expect(() => gate.enter(call(one.token), need, work)).toThrow(/can still run/);
    owner.revoke(one.credential.id);
    go();
    await new Promise((resolve) => setTimeout(resolve));
    expect(ran).toEqual(["start", "rest"]);
  });

  it("does no work while the store is busy", () => {
    const { gate, owner, one, file } = setup();
    owner.grant(one.credential.id, tides, "read");
    let ran = false;
    open(file).locked(() => {
      expect(() => gate.enter(call(one.token), { project: tides, scope: "read" }, () => { ran = true; })).toThrow(/locked/);
    });
    expect(ran).toBe(false);
  });
});

describe("a project that was removed", () => {
  it("is closed for listing, requests and work that waits, and for no other project", () => {
    const { gate, grants, owner, projects, one } = setup();
    for (const project of [tides, birds]) owner.grant(one.credential.id, project, "assistant");
    let permit: ResearchPermit | undefined;
    gate.enter(call(one.token), { project: tides, scope: "assistant" }, (p) => { permit = p; });
    projects.delete(tides);
    expect(gate.resume(permit!, () => 1)).toEqual({ ok: false, status: 403, reason: "grant" });
    expect(ask(gate, call(one.token), tides, "read")).toBe("grant");
    expect(ask(gate, call(one.token), tides, "assistant")).toBe("grant");
    expect(gate.projects(call(one.token))).toEqual({ ok: true, value: [birds] });
    expect(ask(gate, call(one.token), birds, "assistant")).toBe("done");
    expect(grants.list().map((grant) => grant.project)).toEqual([birds]);
    expect(() => owner.grant(one.credential.id, tides, "read")).toThrow("Unknown project");
  });

  it("does not get its old grants back with the same ID, also if nobody looked in between", () => {
    const { gate, owner, projects, one } = setup();
    const old = owner.grant(one.credential.id, tides, "read");
    let permit: ResearchPermit | undefined;
    gate.enter(call(one.token), { project: tides, scope: "read" }, (p) => { permit = p; });
    projects.set(tides, "second");
    expect(gate.projects(call(one.token))).toEqual({ ok: true, value: [] });
    expect(ask(gate, call(one.token), tides, "read")).toBe("grant");
    const renewed = owner.grant(one.credential.id, tides, "read");
    expect(renewed.id).not.toBe(old.id);
    expect(ask(gate, call(one.token), tides, "read")).toBe("done");
    expect(gate.resume(permit!, () => 1)).toMatchObject({ ok: false });
  });

  it("is decided after the locks, and an unknown answer allows nothing and deletes nothing", () => {
    const { gate, grants, owner, projects, sources, one, registryFile } = setup();
    owner.grant(one.credential.id, tides, "read");
    const other = otherRegistry(registryFile);
    const checking = researchGate(config, origin, { ...sources, projectEpoch: (id) => {
      expect(() => other.exec("BEGIN IMMEDIATE")).toThrow(/locked/);
      return projects.get(id) ?? null;
    } });
    expect(ask(checking, call(one.token), tides, "read")).toBe("done");
    const unsure = researchGate(config, origin, { ...sources, projectEpoch: () => { throw new Error("not loaded"); } });
    let ran = false;
    expect(() => unsure.enter(call(one.token), { project: tides, scope: "read" }, () => { ran = true; })).toThrow("not loaded");
    expect(ran).toBe(false);
    expect(grants.list()).toHaveLength(1);
    expect(ask(gate, call(one.token), tides, "read")).toBe("done");
    // One project without an answer stops the others too, because each check looks at every grant.
    projects.set(birds, "first");
    owner.grant(one.credential.id, birds, "read");
    let known = false;
    const partly: ResearchSources = { ...sources, projectEpoch: (id) => {
      if (id === birds && !known) throw new Error("not loaded");
      return projects.get(id) ?? null;
    } };
    const half = researchGate(config, origin, partly);
    const halfOwner = researchOwner(partly);
    expect(() => half.enter(call(one.token), { project: tides, scope: "read" }, () => { ran = true; })).toThrow("not loaded");
    expect(() => half.projects(call(one.token))).toThrow("not loaded");
    expect(() => halfOwner.change(() => { ran = true; })).toThrow("not loaded");
    expect(ran).toBe(false);
    known = true;
    expect(half.projects(call(one.token))).toEqual({ ok: true, value: [tides, birds].sort() });
    known = false;
    expect(halfOwner.revoke(one.credential.id, birds)).toBe(1);
    expect(ask(half, call(one.token), tides, "read")).toBe("done");
    // Taking access away does not depend on that answer.
    const owner2 = researchOwner({ ...sources, projectEpoch: () => { throw new Error("not loaded"); } });
    expect(owner2.revoke(one.credential.id)).toBe(1);
  });
});

describe("the store", () => {
  it("keeps grants and revocations over a restart, and only what it needs", () => {
    const { gate, grants, sources, owner, one, two, file } = setup();
    owner.grant(one.credential.id, tides, "read");
    owner.grant(two.credential.id, tides, "assistant");
    owner.revoke(two.credential.id, tides);
    grants.close();
    expect(() => ask(gate, call(one.token), tides, "read")).toThrow();

    const again = open(file);
    const restarted = researchGate(config, origin, { ...sources, grants: again });
    expect(ask(restarted, call(one.token), tides, "read")).toBe("done");
    expect(ask(restarted, call(two.token), tides, "read")).toBe("grant");
    expect(Object.keys(again.list()[0]!).sort()).toEqual(["epoch", "grantedAt", "id", "phone", "project", "scope"]);
    const bytes = readFileSync(file).toString("latin1");
    for (const secret of [one.token, two.token, user, "first phone"]) expect(bytes).not.toContain(secret);
  });

  it("is off without a store, and an empty store allows nothing", () => {
    const { one } = setup();
    const off = researchGate(config, origin, null);
    expect(ask(off, call(one.token), tides, "read")).toBe("off");
    expect(off.projects(call(one.token))).toEqual({ ok: false, status: 403, reason: "off" });
    expect(off.resume({ grant: randomUUID(), phone: one.credential.id, project: tides, scope: "read" }, () => 1)).toMatchObject({ reason: "off" });
  });

  it("does not open the registry or any file that is not its own, and leaves it as it was", () => {
    const { dir } = setup();
    const registry = path.join(dir, "other-registry.db");
    const db = new DatabaseSync(registry);
    db.exec("CREATE TABLE workstreams(id TEXT)");
    db.close();
    const text = path.join(dir, "notes.md");
    writeFileSync(text, "notes");
    for (const file of [registry, text]) {
      chmodSync(file, 0o600);
      const before = readFileSync(file);
      expect(() => new ResearchGrants(file)).toThrow(/does not hold/);
      expect(readFileSync(file)).toEqual(before);
    }
  });

  it("needs a private place, and recovers from an interrupted first opening", () => {
    const { dir, file } = setup();
    const at = (name: string) => path.join(dir, name);
    symlinkSync(file, at("link.db"));
    // The umask can take away what a mode asks for at creation.
    writeFileSync(at("open.db"), "");
    chmodSync(at("open.db"), 0o644);
    mkdirSync(at("open"));
    chmodSync(at("open"), 0o755);
    for (const bad of [at("link.db"), at("open.db"), at("open/grants.db"), at("missing/grants.db"), "grants.db", ":memory:"]) {
      expect(() => new ResearchGrants(bad), bad).toThrow();
    }
    writeFileSync(at("empty.db"), "", { mode: 0o600 });
    expect(open(at("empty.db")).list()).toEqual([]);
    linkSync(file, at("second-name.db"));
    expect(() => new ResearchGrants(file)).toThrow(/private/);
  });
});

it("needs the trusted proxy, one owner and the exact private address", () => {
  const { sources } = setup();
  const make = (changes: Partial<typeof config>, at = origin) => () => researchGate({ ...config, ...changes }, at, sources);
  expect(make({})).not.toThrow();
  for (const changes of [
    { ready: false }, { browserSignIn: false }, { requireTailscaleIdentity: false }, { trustedTailscaleUsers: [] },
    { trustedTailscaleUsers: [user, "other@example.org"] }, { allowedHosts: [] }, { allowedHosts: [host, "other.example.ts.net"] }, { allowedHosts: ["localhost"] },
  ]) expect(make(changes), JSON.stringify(changes)).toThrow();
  for (const at of [`http://${host}:8443`, "https://other.example.ts.net:8443", `${origin}/`, "hub"]) expect(make({}, at), at).toThrow();
});

it("changes nothing for the control of machines, in both directions", async () => {
  const { registry, registryFile, gate, owner, one, two } = setup();
  const hub = new HubStore(":memory:");
  cleanup.push(() => hub.close());
  hub.enroll("laptop");
  hub.grant(one.credential.id, "laptop");
  const schema = () => registry.getDatabase().prepare("SELECT type,name,sql FROM sqlite_schema ORDER BY name").all();
  const before = schema();
  owner.grant(two.credential.id, tides, "assistant");

  const server = createHubControl(config, registry.phoneCredentials, hub);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanup.push(() => { server.close(); });
  const status = (token: string, url: string) => new Promise<number | undefined>((resolve, reject) => {
    http.get({ host: "127.0.0.1", port: (server.address() as { port: number }).port, path: url, headers: { ...call(token).headers } as http.OutgoingHttpHeaders },
      (res) => { res.resume(); resolve(res.statusCode); }).on("error", reject);
  });
  // The first phone controls a machine and reads no research. The second one is the reverse.
  expect(await status(one.token, "/phone/control/status")).toBe(200);
  expect(ask(gate, call(one.token), tides, "read")).toBe("grant");
  expect(await status(two.token, "/phone/control/status")).toBe(403);
  expect(ask(gate, call(two.token), tides, "assistant")).toBe("done");
  expect(() => hub.view(two.credential.id)).toThrow();

  owner.revoke(two.credential.id);
  expect(await status(one.token, "/phone/control/status")).toBe(200);
  expect(schema()).toEqual(before);
  expect(readFileSync(registryFile).toString("latin1")).not.toContain("research_grants");
});
