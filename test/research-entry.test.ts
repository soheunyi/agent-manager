import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hubEnvironment } from "../scripts/hub.ts";
import { createHubControl } from "../server/hubControl.ts";
import { HubStore } from "../server/hubStore.ts";
import { loadPhoneProjectionConfig } from "../server/phoneServer.ts";
import { Registry } from "../server/registry.ts";
import { ResearchGrants, researchOwner } from "../server/researchAccess.ts";
import { researchEntry, type ResearchPage, type ResearchReadSource, type ResearchText } from "../server/researchEntry.ts";

// Everything here is invented. The listener is the real one, on a free local port.
const user = "owner@example.org";
const host = "hub.example.ts.net";
const origin = `https://${host}:8443`;
const config = loadPhoneProjectionConfig(hubEnvironment({ BackendState: "Running", Self: { Online: true, DNSName: host } }, user));
const tides = randomUUID();
const birds = randomUUID();
const note = "note-" + "0a1b".repeat(16);

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
  vi.restoreAllMocks();
});

interface Answer { status: number; headers: http.IncomingHttpHeaders; text: string }
const page: ResearchPage = {
  html: "<!doctype html><title>Research</title><script type=module src=/phone/research/assets/app.js></script>",
  files: new Map([["assets/app.js", { type: "text/javascript", body: Buffer.from("fetch('api/projects')") }]]),
};

async function setup(enabled = true) {
  const dir = mkdtempSync(path.join(tmpdir(), "atlas-entry-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const registry = new Registry(path.join(dir, "registry.db"), { cacheFile: ":memory:" });
  cleanup.push(() => registry.close());
  const hub = new HubStore(":memory:");
  cleanup.push(() => hub.close());
  hub.enroll("laptop");
  const phones = registry.phoneCredentials;
  const reader = phones.issue({ label: "reads research" });
  const controller = phones.issue({ label: "controls a machine" });
  hub.grant(controller.credential.id, "laptop");
  const grants = new ResearchGrants(path.join(dir, "research-grants.db"));
  cleanup.push(() => grants.close());

  /** Copies by project: when it was added, and its stored texts. */
  const copies = new Map<string, { epoch: string; version: string; texts: Map<string, ResearchText> }>();
  for (const [id, title] of [[tides, "Tide pools"], [birds, "Birds"]] as const) {
    copies.set(id, { epoch: "first", version: "v1", texts: new Map([
      ["", { epoch: "first", version: "v1", json: JSON.stringify({ title, items: [note] }) }],
      [note, { epoch: "first", version: "v1", json: JSON.stringify({ text: `A note about ${title}` }) }],
    ]) });
  }
  const read = vi.fn((project: string, id: string) => copies.get(project)?.texts.get(id) ?? null);
  const source: ResearchReadSource = {
    projectEpoch: (project) => copies.get(project)?.epoch ?? null,
    overview: (project) => read(project, ""),
    item: (project, version, id) => copies.get(project)?.version === version ? read(project, id) : "changed",
  };
  const owner = researchOwner({ grants, registry: registry.getDatabase(), projectEpoch: source.projectEpoch });
  const entry = researchEntry({ config, registry: registry.getDatabase(), grants, source, page });
  const server = createHubControl(config, phones, hub, enabled ? entry : undefined);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanup.push(() => { server.closeAllConnections(); server.close(); });
  const { port } = server.address() as { port: number };

  const get = (url: string, token: string | null, headers: http.OutgoingHttpHeaders = {}, method = "GET", body?: string) =>
    new Promise<Answer>((resolve, reject) => {
      const all = { host: `${host}:8443`, "tailscale-user-login": user, ...(token && { cookie: `am_phone_token=${token}` }), ...(url.includes("/items/") && { "if-match": '"v1"' }), ...(body !== undefined && { "content-length": body.length }), ...headers };
      const req = http.request({ host: "127.0.0.1", port, path: url, method, headers: Object.fromEntries(Object.entries(all).filter(([, v]) => v !== undefined)) }, (res) => {
        let text = "";
        res.setEncoding("utf8").on("data", (part) => { text += part; });
        res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, text }));
      });
      req.on("error", reject);
      req.end(body);
    });
  const signIn = (token: string, headers: http.OutgoingHttpHeaders = {}) =>
    get("/phone/research/", null, { authorization: `Bearer ${token}`, "x-am-phone-sign-in": "1", "sec-fetch-site": "same-origin", ...headers });
  return { registry, hub, phones, reader, controller, grants, copies, read, source, owner, get, signIn };
}
const root = "/phone/research/";
const html = { accept: "text/html" };
const at = (project: string, item?: string) => `${root}api/projects/${project}${item === undefined ? "" : `/items/${item}`}`;

describe("a phone with a research grant and no machine grant", () => {
  it("signs in, opens the page, and reads only its own project", async () => {
    const { owner, reader, get, signIn, read } = await setup();
    owner.grant(reader.credential.id, tides, "read");

    const signed = await signIn(reader.token);
    expect(signed.status).toBe(204);
    expect(signed.headers["set-cookie"]).toEqual([`am_phone_token=${reader.token}; HttpOnly; Secure; SameSite=Strict; Path=/phone; Max-Age=86400`]);

    const opened = await get(root, reader.token, html);
    expect([opened.status, opened.text]).toEqual([200, page.html]);
    expect(opened.headers["content-security-policy"]).toMatch(/default-src 'none'; script-src 'self';/);
    expect((await get(`${root}assets/app.js`, reader.token)).headers["content-type"]).toBe("text/javascript");

    expect(JSON.parse((await get(`${root}api/projects`, reader.token)).text)).toEqual({ projects: [tides] });
    expect(JSON.parse((await get(at(tides), reader.token)).text)).toEqual({ title: "Tide pools", items: [note] });
    expect(JSON.parse((await get(at(tides, note), reader.token)).text)).toEqual({ text: "A note about Tide pools" });

    read.mockClear();
    for (const url of [at(birds), at(birds, note), at(randomUUID())]) {
      const refused = await get(url, reader.token);
      expect([refused.status, refused.text]).toEqual([403, '{"error":"No access."}']);
    }
    expect(read).not.toHaveBeenCalled();
    // It still controls no machine.
    expect((await get("/phone/control/status", reader.token)).status).toBe(403);
    expect((await get("/phone/control/", reader.token, html)).status).toBe(403);
  });

  it("never gets an answer that a browser may keep, or one that has the credential in it", async () => {
    const { owner, reader, get, signIn } = await setup();
    owner.grant(reader.credential.id, tides, "read");
    const answers = [
      await signIn(reader.token), await signIn("wrong"), await get(root, null, html), await get(root, reader.token, html), await get(`${root}assets/app.js`, reader.token),
      await get(`${root}api/projects`, reader.token), await get(at(tides), reader.token), await get(at(tides, note), reader.token), await get(at(birds), reader.token), await get(`${root}none`, reader.token),
    ];
    for (const { headers, text } of answers) {
      expect(headers).toMatchObject({ "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "x-frame-options": "DENY", "cross-origin-resource-policy": "same-origin" });
      expect(headers["last-modified"] ?? headers.location).toBeUndefined();
      expect(text).not.toContain(reader.token);
    }
    expect(answers.slice(1).every(({ headers }) => headers["set-cookie"] === undefined)).toBe(true);
  });

  it("loses access with the next request: grant, phone, project, and a project that was added again", async () => {
    const { owner, phones, reader, copies, get, signIn } = await setup();
    const phone = reader.credential.id;
    const all = async () => (await Promise.all([get(at(tides), reader.token), get(at(tides, note), reader.token), get(root, reader.token), get(`${root}assets/app.js`, reader.token), signIn(reader.token)])).map((a) => a.status);
    owner.grant(phone, tides, "read");
    expect(await all()).toEqual([200, 200, 200, 200, 204]);
    owner.revoke(phone, tides);
    expect(await all()).toEqual([403, 403, 403, 403, 403]);

    owner.grant(phone, tides, "read");
    const copy = copies.get(tides)!;
    copies.delete(tides);
    expect(await all()).toEqual([403, 403, 403, 403, 403]);
    copies.set(tides, { epoch: "second", version: "v2", texts: new Map([["", { epoch: "second", version: "v2", json: "{}" }]]) });
    expect(await all()).toEqual([403, 403, 403, 403, 403]);
    expect(JSON.parse((await get(`${root}api/projects`, reader.token)).text)).toEqual({ projects: [] });

    copies.set(tides, copy);
    owner.grant(phone, tides, "read");
    expect((await get(at(tides), reader.token)).status).toBe(200);
    phones.revoke(phone);
    expect(await all()).toEqual([401, 401, 401, 401, 401]);
  });

  it("does not get a text that was stored before the project was added again", async () => {
    const { owner, reader, copies, get } = await setup();
    vi.spyOn(console, "error").mockImplementation(() => {});
    copies.get(tides)!.epoch = "second";
    owner.grant(reader.credential.id, tides, "read");
    for (const url of [at(tides), at(tides, note)]) {
      const answer = await get(url, reader.token);
      expect([answer.status, answer.text]).toEqual([503, '{"error":"Not available now. Try again."}']);
    }
  });
});

describe("an item", () => {
  /** A newer complete copy in the same epoch. The note has the same ID. */
  const update = (copies: Awaited<ReturnType<typeof setup>>["copies"], version: string, withNote = true) => {
    copies.set(tides, { epoch: "first", version, texts: new Map([
      ["", { epoch: "first", version, json: JSON.stringify({ title: "Tide pools", items: withNote ? [note] : [] }) }],
      ...(withNote ? [[note, { epoch: "first", version, json: JSON.stringify({ text: `The note of ${version}` }) }] as const] : []),
    ]) });
  };
  const pin = (version: string | undefined) => ({ "if-match": version });

  it("comes from the copy of the overview, as long as this is the current one", async () => {
    const { owner, reader, get } = await setup();
    owner.grant(reader.credential.id, tides, "read");
    const overview = await get(at(tides), reader.token);
    expect(overview.headers.etag).toBe('"v1"');
    for (let i = 0; i < 2; i++) {
      const item = await get(at(tides, note), reader.token, pin(overview.headers.etag));
      expect([item.status, item.headers.etag, JSON.parse(item.text)]).toEqual([200, '"v1"', { text: "A note about Tide pools" }]);
    }
    expect((await get(at(tides, "note-none"), reader.token, pin(overview.headers.etag))).status).toBe(404);
  });

  it("is refused when the project changed after the overview, and comes again after a deliberate refresh", async () => {
    const { owner, reader, copies, get } = await setup();
    owner.grant(reader.credential.id, tides, "read");
    const old = (await get(at(tides), reader.token)).headers.etag;
    update(copies, "v2");
    const refused = await get(at(tides, note), reader.token, pin(old));
    expect([refused.status, refused.headers.etag, refused.text]).toEqual([412, undefined, '{"error":"This project has a newer copy. Load the overview again."}']);
    const now = (await get(at(tides), reader.token)).headers.etag;
    expect(now).toBe('"v2"');
    expect(JSON.parse((await get(at(tides, note), reader.token, pin(now))).text)).toEqual({ text: "The note of v2" });
    // Also when the newer copy does not have the item, and when the version was never there.
    update(copies, "v3", false);
    expect((await get(at(tides, note), reader.token, pin(now))).status).toBe(412);
    expect((await get(at(tides, note), reader.token, pin('"v3"'))).status).toBe(404);
    expect((await get(at(tides, note), reader.token, pin('"v9"'))).status).toBe(412);
  });

  it("needs exactly one version, and tells nothing about it without access", async () => {
    const { owner, reader, get, read } = await setup();
    for (const version of [undefined, '"v1"', '"v9"']) expect((await get(at(tides, note), reader.token, pin(version))).status).toBe(403);
    owner.grant(reader.credential.id, tides, "read");
    for (const version of [undefined, "", "*", "v1", 'W/"v1"', '"v1", "v2"', '""', '"v 1"', `"${"v".repeat(129)}"`]) {
      const answer = await get(at(tides, note), reader.token, pin(version));
      expect([answer.status, answer.headers.etag], String(version)).toEqual([428, undefined]);
    }
    expect(read).not.toHaveBeenCalled();
  });

  it("is not sent if the source gives another version than it was asked for", async () => {
    const { owner, reader, copies, source, get, read } = await setup();
    vi.spyOn(console, "error").mockImplementation(() => {});
    owner.grant(reader.credential.id, tides, "read");
    source.item = (project, _, id) => read(project, id);
    update(copies, "v2");
    const answer = await get(at(tides, note), reader.token, pin('"v1"'));
    expect([answer.status, answer.text.includes("v2")]).toEqual([412, false]);
    // A version that would break the header is a fault of the source.
    update(copies, 'v"3');
    expect((await get(at(tides), reader.token)).status).toBe(503);
  });
});

describe("the access header", () => {
  const name = "x-atlas-research-access";
  const pin = (version: string) => ({ "if-match": version });
  type Entry = Awaited<ReturnType<typeof setup>>;
  /** Another complete copy of the same project, with the note or without it. */
  const put = (copies: Entry["copies"], version: string, epoch = "first", items = [note]) => copies.set(tides, { epoch, version, texts: new Map(["", ...items].map((id) => [id, { epoch, version, json: JSON.stringify({ id, version }) }])) });
  const tagOf = async ({ get, reader }: Entry) => String((await get(at(tides), reader.token)).headers[name]);

  it("is the same on every answer about the project, also when there is nothing to read, and through an edit", async () => {
    const t = await setup();
    const { owner, reader, copies, get } = t;
    const phone = reader.credential.id;
    const grant = owner.grant(phone, tides, "read");
    const tag = await tagOf(t);
    expect(tag).toMatch(/^[a-f0-9]{64}$/);

    const answers = [await get(at(tides), reader.token), await get(at(tides, note), reader.token), await get(at(tides, "note-none"), reader.token), await get(at(tides, note), reader.token, pin('"v9"')), await get(at(tides, note), reader.token, pin("*"))];
    put(copies, "v2");
    answers.push(await get(at(tides), reader.token), await get(at(tides, note), reader.token), await get(at(tides, note), reader.token, pin('"v2"')));
    // The same choice again is the same grant.
    owner.grant(phone, tides, "read");
    copies.get(tides)!.texts.clear();
    answers.push(await get(at(tides), reader.token));
    expect(answers.map((a) => [a.status, a.headers.etag, a.headers[name]])).toEqual([
      [200, '"v1"', tag], [200, '"v1"', tag], [404, undefined, tag], [412, undefined, tag], [428, undefined, tag], [200, '"v2"', tag], [412, undefined, tag], [200, '"v2"', tag], [404, undefined, tag],
    ]);
    for (const { headers, text } of answers) {
      expect(headers["cache-control"]).toBe("no-store");
      // Nothing that it is made from, and no plain hash of it that another place could have.
      const all = JSON.stringify(headers) + text;
      for (const secret of [grant.id, phone, reader.token, createHash("sha256").update(grant.id).digest("hex")]) expect(all).not.toContain(secret);
      expect(text).not.toContain(tag);
    }
  });

  it("is another one after the access ended and came back, with the same project and the same copy", async () => {
    const t = await setup();
    const { owner, reader, copies, get } = t;
    const phone = reader.credential.id;
    const tags = new Set<string>();
    owner.grant(phone, tides, "read");
    const first = await get(at(tides), reader.token);
    tags.add(String(first.headers[name]));

    // The phone sends nothing in between, so the answers are all that it can learn from.
    owner.revoke(phone, tides);
    owner.grant(phone, tides, "read");
    const again = await get(at(tides), reader.token);
    expect([again.status, again.headers.etag, again.text]).toEqual([200, first.headers.etag, first.text]);
    tags.add(String(again.headers[name]));

    // Turned off, added again and granted again.
    owner.change(() => { copies.delete(tides); });
    put(copies, "v2", "second");
    owner.grant(phone, tides, "read");
    tags.add(await tagOf(t));
    // The same project and copy, but without the owner's change() in between.
    put(copies, "v2", "third");
    owner.grant(phone, tides, "read");
    tags.add(await tagOf(t));
    // Another scope ends the grant too.
    owner.grant(phone, tides, "assistant");
    tags.add(await tagOf(t));
    expect(tags.size).toBe(5);
    // An item of the new time has the new one, also if the copy of the page does not fit any more.
    const now = await tagOf(t);
    for (const version of ['"v1"', '"v2"']) expect((await get(at(tides, note), reader.token, pin(version))).headers[name]).toBe(now);
  });

  it("differs by phone and by project", async () => {
    const { owner, reader, controller, get } = await setup();
    owner.grant(reader.credential.id, tides, "read");
    owner.grant(reader.credential.id, birds, "read");
    owner.grant(controller.credential.id, tides, "read");
    const tags = await Promise.all([get(at(tides), reader.token), get(at(birds), reader.token), get(at(tides), controller.token)]);
    expect(new Set(tags.map((a) => a.headers[name])).size).toBe(3);
  });

  it("is on no answer without access, and opens nothing itself", async () => {
    const t = await setup();
    const { owner, phones, reader, controller, source, get, signIn } = t;
    vi.spyOn(console, "error").mockImplementation(() => {});
    owner.grant(reader.credential.id, tides, "read");
    const tag = await tagOf(t);
    const sent = { [name]: tag };
    const without = async (url: string, token: string | null, status: number, headers: http.OutgoingHttpHeaders = {}, method = "GET") => {
      const answer = await get(url, token, { ...sent, ...headers }, method);
      expect([answer.status, answer.headers[name], JSON.stringify(answer).includes(tag)], `${url} ${status}`).toEqual([status, undefined, false]);
    };
    for (const url of [at(tides), at(tides, note)]) {
      await without(url, null, 401);
      await without(url, "wrong", 401);
      await without(url, controller.token, 403);
      await without(url, reader.token, 403, { "tailscale-user-login": "other@example.org" });
      await without(url, reader.token, 403, { origin: "https://evil.invalid" });
      await without(url, reader.token, 403, { "sec-fetch-site": "same-site" });
      await without(url, reader.token, 405, {}, "DELETE");
    }
    for (const url of [at(birds), at(birds, note), at(randomUUID())]) await without(url, reader.token, 403);
    for (const url of [at("x"), at(tides, "CURRENT.md")]) await without(url, reader.token, 404);
    // These answers are about no single project.
    await without(`${root}api/projects`, reader.token, 200);
    await without(root, reader.token, 200, html);
    await without(`${root}assets/app.js`, reader.token, 200);
    expect((await signIn(reader.token, sent)).headers[name]).toBeUndefined();

    const overview = source.overview;
    source.overview = () => { throw new Error("busy"); };
    await without(at(tides), reader.token, 503);
    source.overview = overview;
    owner.revoke(reader.credential.id, tides);
    await without(at(tides), reader.token, 403);
    owner.grant(reader.credential.id, tides, "read");
    phones.revoke(reader.credential.id);
    await without(at(tides), reader.token, 401);
  });
});

describe("sign-in", () => {
  it("shows its own form, and says so if the credential has no research access", async () => {
    const { controller, get } = await setup();
    const fresh = await get(root, null, html);
    expect(fresh.status).toBe(401);
    expect(fresh.text).toContain('const path = "/phone/research/"');
    expect(fresh.text).toContain("<h1>Research</h1>");
    const other = await get(root, controller.token, html);
    expect(other.status).toBe(403);
    expect(other.text).toContain("This credential has no research access.");
    expect(other.text).not.toContain("/phone/control/");
    expect((await get(root, null)).text).toBe('{"error":"Sign in on the research page."}');
  });

  it("gives no cookie without a project to read, for a machine grant alone, or for a cookie", async () => {
    const { owner, reader, controller, get, signIn } = await setup();
    for (const { token } of [reader, controller]) {
      const answer = await signIn(token);
      expect([answer.status, answer.headers["set-cookie"]]).toEqual([403, undefined]);
    }
    owner.grant(reader.credential.id, tides, "read");
    // The cookie is valid, but it is not the credential that the user typed.
    for (const authorization of [undefined, "Bearer wrong", `Bearer ${controller.token}`]) {
      const answer = await signIn(reader.token, { authorization, cookie: `am_phone_token=${reader.token}` });
      expect([answer.status >= 401, answer.headers["set-cookie"]]).toEqual([true, undefined]);
    }
    expect((await signIn(reader.token)).status).toBe(204);
    const elsewhere = await get(`${root}api/projects`, null, { authorization: `Bearer ${reader.token}`, "x-am-phone-sign-in": "1" });
    expect([elsewhere.status, elsewhere.headers["set-cookie"]]).toEqual([403, undefined]);
  });

  it("and reading work only from the page itself, by its owner", async () => {
    const { owner, reader, get, signIn } = await setup();
    owner.grant(reader.credential.id, tides, "read");
    for (const headers of [{ origin: `https://${host}` }, { origin: "https://evil.invalid" }, { "sec-fetch-site": "same-site" }, { "sec-fetch-site": "cross-site" }]) {
      const signed = await signIn(reader.token, headers);
      expect([signed.status, signed.headers["set-cookie"]], JSON.stringify(headers)).toEqual([403, undefined]);
      for (const url of [`${root}api/projects`, at(tides), `${root}assets/app.js`]) expect((await get(url, reader.token, headers)).status).toBe(403);
    }
    for (const headers of [{ "tailscale-user-login": "other@example.org" }, { "tailscale-user-login": undefined }, { host }, { host: "evil.invalid" }]) {
      expect((await get(at(tides), reader.token, headers)).status).toBe(403);
      expect((await signIn(reader.token, headers)).status).toBe(403);
    }
    // A link from elsewhere may open the page, and the page's own requests carry its origin.
    expect((await get(root, reader.token, { ...html, "sec-fetch-site": "cross-site" })).status).toBe(200);
    expect((await get(at(tides), reader.token, { origin, "sec-fetch-site": "same-origin" })).status).toBe(200);
  });
});

it("only reads, and takes no credential or other question in the address", async () => {
  const { owner, reader, get, read } = await setup();
  owner.grant(reader.credential.id, tides, "assistant");
  const headers = { origin, "x-am-research": "1", "x-am-control": "1", "content-type": "application/json" };
  for (const method of ["POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS"]) {
    for (const url of [root, `${root}api/projects`, at(tides), `${root}commands`]) expect((await get(url, reader.token, headers, method, method === "HEAD" ? undefined : "{}")).status).toBe(405);
  }
  for (const url of [`${root}?token=${reader.token}`, `${at(tides)}?access_token=${reader.token}`, `${root}api/projects?project=${birds}`]) expect((await get(url, null)).status).toBe(400);
  for (const url of [at("x"), at(tides.toUpperCase()), at(tides, ""), at(tides, "../" + birds), at(tides, "%2e%2e"), at(tides, "CURRENT.md"), `${at(tides, note)}/more`, `${at(tides)}/files/${note}`, `${root}api`, `${root}assets/`, `${root}assets/../index.html`]) {
    expect((await get(url, reader.token)).status, url).toBe(404);
  }
  expect(read).not.toHaveBeenCalled();
});

it("says that nothing is there yet, and fails closed without naming the cause", async () => {
  const { owner, reader, copies, source, get, read } = await setup();
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  owner.grant(reader.credential.id, tides, "read");
  expect((await get(at(tides, "note-none"), reader.token)).status).toBe(404);
  copies.get(tides)!.texts.clear();
  expect((await get(at(tides), reader.token)).text).toBe('{"error":"No complete copy yet."}');
  expect(log).not.toHaveBeenCalled();

  read.mockImplementation(() => { throw new Error("/private/canary"); });
  const failed = await get(at(tides), reader.token);
  expect([failed.status, failed.text]).toEqual([503, '{"error":"Not available now. Try again."}']);
  source.projectEpoch = () => { throw new Error("/private/canary"); };
  for (const url of [root, `${root}api/projects`, at(tides)]) expect((await get(url, reader.token, html)).status).toBe(503);
  expect(JSON.stringify(log.mock.calls)).not.toContain("canary");
});

it("does not exist while it is off, and never changes the control page", async () => {
  const off = await setup(false);
  off.owner.grant(off.reader.credential.id, tides, "read");
  for (const url of [root, `${root}api/projects`, at(tides)]) expect((await off.get(url, off.reader.token, html)).status).toBe(404);
  expect((await off.signIn(off.reader.token)).status).toBe(404);

  const on = await setup();
  on.owner.grant(on.reader.credential.id, tides, "assistant");
  // A nonce and the time of a report differ in each answer.
  const plain = ({ status, headers, text }: Answer) => ({ status, headers: { ...headers, date: "", "content-security-policy": "" }, text: text.replace(/nonce="[^"]+"/g, "") });
  for (const [url, who, headers] of [
    ["/phone/control/", "controller", html], ["/phone/control/status", "controller", {}], ["/phone/control/", "reader", html], ["/phone/control/status", "reader", {}],
    ["/phone/control/", null, html], ["/phone/research", "reader", html], ["/phone/", "reader", html], ["/device/poll", null, {}],
  ] as const) {
    const ask = async (side: typeof on) => plain(await side.get(url, who && side[who].token, headers));
    expect(await ask(on), url).toEqual(await ask(off));
  }
  for (const side of [on, off]) {
    const signed = (token: string) => side.get("/phone/control/", null, { authorization: `Bearer ${token}`, "x-am-phone-sign-in": "1" });
    expect((await signed(side.controller.token)).status).toBe(204);
    const reader = await signed(side.reader.token);
    expect([reader.status, reader.headers["set-cookie"]]).toEqual([403, undefined]);
  }
});
