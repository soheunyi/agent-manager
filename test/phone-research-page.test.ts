// The private research page on the phone: what it accepts, asks for, keeps and drops. Invented data only.

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { readItem, readOverview, type PhoneOverview } from "../shared/phoneResearch.ts";
import { PhoneResearch } from "../web/src/phoneResearch/PhoneResearch.tsx";
import { createReader, type Reader } from "../web/src/phoneResearch/reader.ts";

const A = "aaaaaaaa-0000-4000-8000-000000000001", B = "bbbbbbbb-0000-4000-8000-000000000002";
const NOW = new Date(2031, 4, 20, 15, 0).getTime();
const overview = (project: string, title: string, more: Partial<PhoneOverview["copy"]> = {}, stale: PhoneOverview["sync"]["stale"] = null): PhoneOverview => ({
  format: 1, project, title,
  copy: {
    copiedAt: NOW - 3_600_000, omitted: 0, current: true,
    records: [
      { id: "record-1", title: "Correct for **air pressure**", date: "2031-05-12", significance: "major", superseded: false },
      { id: "record-2", title: "Use the south gauge", date: "2031-05-09", significance: null, superseded: true },
    ],
    notes: [{ id: "note-1", title: "Cold nights" }, { id: "note-2", title: "" }], ...more,
  },
  sync: { laptopSeenAt: NOW - 1_800_000, stale },
});
type Answer = { status?: number; body?: unknown; etag?: string | null } | Error;

/** A Hub in memory that keeps the rules of the entry. `hold` keeps an answer back until it is let go. */
function setup() {
  const hub = {
    versions: { [A]: "v1", [B]: "w1" } as Record<string, string>,
    overviews: { [A]: overview(A, "Tides"), [B]: overview(B, "Ovens", { records: [], notes: [{ id: "note-9", title: "Dough rises" }] }) } as Record<string, PhoneOverview>,
    rules: {} as Record<string, () => Answer>,
    held: {} as Record<string, () => void>,
    hold: new Set<string>(),
  };
  const asked: { path: string; version: string | null; init: RequestInit }[] = [];
  const usual = (path: string, version: string | null): Answer => {
    if (path === "") return { body: { projects: Object.keys(hub.versions) } };
    const [, project = "", , id] = path.split("/");
    if (!hub.versions[project]) return { status: 403 };
    if (!id) return { body: hub.overviews[project], etag: `"${hub.versions[project]}"` };
    if (!version) return { status: 428 };
    if (version !== `"${hub.versions[project]}"`) return { status: 412 };
    return { body: { format: 1, id, text: `${id} of ${project === A ? "Tides" : "Ovens"} in ${hub.versions[project]}` }, etag: version };
  };
  const reader = createReader(async (input, init = {}) => {
    const path = String(input).replace("/phone/research/api/projects", "");
    const version = new Headers(init.headers).get("if-match");
    asked.push({ path, version, init });
    const answer = (hub.rules[path] ?? (() => usual(path, version)))();
    if (hub.hold.has(path)) {
      await new Promise<void>((ok, no) => {
        hub.held[path] = ok;
        init.signal?.addEventListener("abort", () => no(new DOMException("stopped", "AbortError")));
      });
    }
    if (answer instanceof Error) throw answer;
    const { status = 200, body = { error: "no" }, etag = null } = answer;
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: etag === null ? {} : { etag } });
  });
  return { hub, reader, asked, paths: () => asked.map((a) => a.path) };
}
const html = (reader: Reader, startTab?: "History" | "Notes") => renderToStaticMarkup(createElement(PhoneResearch, { reader, now: NOW, startTab }));
const text = (reader: Reader, id: string) => {
  const item = reader.get().items[id];
  return item?.state === "ready" ? item.text : item?.state;
};
const started = async () => {
  const t = setup();
  await t.reader.start();
  return t;
};

describe("the shape from the source", () => {
  const good = () => JSON.parse(JSON.stringify(overview(A, "Tides", {}, { reason: "away", since: 5 })));
  it("is taken whole, without fields that nobody named", () => {
    const sent = good();
    sent.root = sent.copy.root = sent.copy.records[0].path = sent.sync.host = "/invented/private/path";
    expect(readOverview(sent, A)).toEqual(good());
    expect(readItem({ format: 1, id: "current", text: "x", path: "/invented" }, "current")).toEqual({ format: 1, id: "current", text: "x" });
  });

  it.each<[string, (o: any) => void]>([
    ["another project", (o) => { o.project = B; }],
    ["another format", (o) => { o.format = 2; }],
    ["no title", (o) => { delete o.title; }],
    ["no time", (o) => { o.copy.copiedAt = "today"; }],
    ["no count of omitted files", (o) => { delete o.copy.omitted; }],
    ["an unknown significance", (o) => { o.copy.records[0].significance = "huge"; }],
    ["a missing superseded", (o) => { delete o.copy.records[0].superseded; }],
    ["an ID that is a path", (o) => { o.copy.notes[0].id = "../../api"; }],
    ["an ID twice", (o) => { o.copy.notes[0].id = "record-1"; }],
    ["a record named current", (o) => { o.copy.records[0].id = "current"; }],
    ["an unknown reason", (o) => { o.sync.stale.reason = "asleep"; }],
    ["a missing stale", (o) => { delete o.sync.stale; }],
    ["no copy", (o) => { o.copy = null; }],
  ])("is refused with %s", (_name, spoil) => {
    const sent = good();
    spoil(sent);
    expect(readOverview(sent, A)).toBeNull();
  });
  it("is refused if it is no object, and a text if it has another ID", () => {
    for (const bad of [null, [], "x", 1]) expect(readOverview(bad, A)).toBeNull();
    expect(readItem({ format: 1, id: "note-1", text: "x" }, "current")).toBeNull();
  });
  it("is the one in the document for the source owner", () => {
    const doc = readFileSync(join(import.meta.dirname, "../docs/phone-research-page.md"), "utf8");
    const [first, second] = [...doc.matchAll(/```json\n([\s\S]*?)```/g)].map((m) => JSON.parse(m[1]!));
    expect(readOverview(first, first.project)).toEqual(first);
    expect(readItem(second, second.id)).toEqual(second);
  });
});

describe("what the page asks for", () => {
  it("is the list, the overviews and only the texts that were opened, each with the version", async () => {
    const { reader, asked } = await started();
    await reader.open("record-1");
    await reader.open("record-1");
    await reader.open("not-in-the-copy");
    expect(asked.map((a) => [a.path, a.version])).toEqual([["", null], [`/${A}`, null], [`/${B}`, null], [`/${A}/items/record-1`, '"v1"']]);
    for (const { init } of asked) {
      expect(init).toMatchObject({ cache: "no-store", credentials: "same-origin", redirect: "error", referrerPolicy: "no-referrer" });
      expect([init.method ?? "GET", init.body]).toEqual(["GET", undefined]);
    }
    // Of the other project only the title is kept.
    expect(reader.get().names).toEqual({ [A]: "Tides", [B]: "Ovens" });
    expect(JSON.stringify(reader.get())).not.toContain("Dough rises");
  });

  it("is nothing with a version that could stand for another copy", async () => {
    for (const etag of [null, 'W/"v1"', "v1", '"a", "b"', "*"]) {
      const { hub, reader, paths } = setup();
      hub.rules[`/${A}`] = () => ({ body: overview(A, "Tides"), etag });
      await reader.start();
      expect(reader.get(), String(etag)).toMatchObject({ view: null, blank: "unreadable" });
      await reader.open("record-1");
      expect(paths().some((p) => p.includes("items"))).toBe(false);
    }
  });
});

describe("a newer copy", () => {
  it("does not take away what is shown, and is never mixed with it", async () => {
    const { hub, reader, paths } = await started();
    await reader.open("current");
    hub.versions[A] = "v2";
    hub.overviews[A] = overview(A, "Tides, later");
    await reader.open("record-1");
    expect(reader.get()).toMatchObject({ newer: true, view: { version: '"v1"', overview: { title: "Tides" } } });
    expect([text(reader, "current"), text(reader, "record-1")]).toEqual(["current of Tides in v1", "waiting"]);
    // The Hub would refuse each further text, so the page does not ask.
    const before = paths().length;
    await reader.open("note-1");
    expect([paths().length, text(reader, "note-1")]).toEqual([before, "waiting"]);
    expect(html(reader)).toContain("Show the newer copy");

    await reader.refresh();
    expect(reader.get()).toMatchObject({ newer: false, items: {}, view: { version: '"v2"', overview: { title: "Tides, later" } } });
    await reader.open("current");
    expect(text(reader, "current")).toBe("current of Tides in v2");
  });

  it("is offered when the page comes back, and a failed change keeps the old one", async () => {
    const { hub, reader } = await started();
    await reader.open("current");
    hub.versions[A] = "v2";
    await reader.check();
    expect(reader.get()).toMatchObject({ newer: true, view: { version: '"v1"' } });
    hub.rules[`/${A}`] = () => new TypeError("offline");
    await reader.refresh();
    expect(reader.get()).toMatchObject({ newer: true, away: true, busy: false, view: { version: '"v1"' } });
    expect(text(reader, "current")).toBe("current of Tides in v1");
  });

  it("is not claimed when only the news about the laptop changed", async () => {
    const { hub, reader } = await started();
    await reader.open("current");
    hub.overviews[A] = overview(A, "Tides", {}, { reason: "incomplete", since: NOW - 60_000 });
    await reader.check();
    expect(reader.get().newer).toBe(false);
    expect(text(reader, "current")).toBe("current of Tides in v1");
    expect(html(reader)).toContain("A newer copy did not arrive whole. You see the last complete one. Since 14:59.");
  });

  it("is noticed when a text comes with another version than asked", async () => {
    const { hub, reader } = await started();
    hub.rules[`/${A}/items/current`] = () => ({ body: { format: 1, id: "current", text: "of another copy" }, etag: '"v2"' });
    await reader.open("current");
    expect(reader.get().newer).toBe(true);
    expect(JSON.stringify(reader.get())).not.toContain("of another copy");
  });
});

describe("late answers", () => {
  it("for an earlier project are ignored, also after coming back to it", async () => {
    const { hub, reader, asked } = await started();
    const path = `/${A}/items/current`;
    hub.hold.add(path);
    const late = reader.open("current");
    await reader.choose(B);
    expect(asked.find((a) => a.path === path)!.init.signal!.aborted).toBe(true);
    await late;
    expect(reader.get()).toMatchObject({ chosen: B, items: {}, view: { overview: { title: "Ovens" } } });
    hub.hold.clear();
    await reader.choose(A);
    expect(reader.get()).toMatchObject({ chosen: A, items: {}, view: { overview: { title: "Tides" } } });
  });

  it("of the old copy do not reach the new one", async () => {
    const { hub, reader } = await started();
    hub.hold.add(`/${A}/items/current`);
    const late = reader.open("current");
    hub.versions[A] = "v2";
    await reader.refresh();
    hub.held[`/${A}/items/current`]!();
    await late;
    expect(reader.get().items).toEqual({});
  });

  it("drop the old project at once, before the next one answers", async () => {
    const { hub, reader } = await started();
    await reader.open("current");
    hub.hold.add(`/${B}`);
    const going = reader.choose(B);
    expect(reader.get()).toMatchObject({ chosen: B, view: null, blank: "loading", items: {} });
    expect(html(reader)).not.toContain("air pressure");
    hub.held[`/${B}`]!();
    await going;
    expect(reader.get().view?.overview.title).toBe("Ovens");
  });
});

describe("lost access", () => {
  const places: [string, (t: Awaited<ReturnType<typeof started>>) => Promise<void>][] = [
    ["a text", ({ reader }) => reader.open("record-1")], ["a look for news", ({ reader }) => reader.check()], ["another project", ({ reader }) => reader.choose(B)],
  ];
  for (const status of [401, 403]) {
    it.each(places)(`drops everything after a ${status} for %s, and nothing late comes back`, async (_name, act) => {
      const t = await started();
      const { hub, reader, paths } = t;
      await reader.open("current");
      hub.hold.add(`/${A}/items/note-1`);
      const late = reader.open("note-1");
      for (const path of [`/${A}/items/record-1`, `/${A}`, `/${B}`]) hub.rules[path] = () => ({ status });
      await act(t);
      hub.held[`/${A}/items/note-1`]?.();
      await late;
      expect(reader.get()).toEqual({ phase: "ended", why: status === 401 ? "sign-in" : "access", projects: [], names: {}, chosen: null, view: null, blank: null, items: {}, newer: false, busy: false, away: false });
      const before = paths().length;
      await reader.start();
      await reader.check();
      await reader.refresh();
      await reader.choose(A);
      await reader.open("current");
      expect([paths().length, reader.get().phase]).toEqual([before, "ended"]);
      const page = html(reader);
      expect(page).toContain('href="/phone/research/"');
      for (const word of ["Tides", "Ovens", "pressure", "Cold nights"]) expect(page).not.toContain(word);
    });
  }

  it("to the other project only takes it off the list", async () => {
    const { hub, reader } = setup();
    hub.rules[`/${B}`] = () => ({ status: 403 });
    await reader.start();
    expect(reader.get()).toMatchObject({ phase: "ready", projects: [A], chosen: A });
  });

  it("is also a copy that is gone", async () => {
    const { hub, reader } = await started();
    await reader.open("current");
    hub.rules[`/${A}`] = () => ({ status: 404 });
    await reader.check();
    expect(reader.get()).toMatchObject({ view: null, blank: "none", items: {} });
    expect(html(reader)).toContain("no complete copy");
  });
});

describe("a Hub that does not answer", () => {
  it.each<[string, Answer]>([["no network", new TypeError("offline")], ["503", { status: 503 }], ["500", { status: 500 }]])("keeps what was loaded with %s", async (_name, answer) => {
    const { hub, reader } = await started();
    await reader.open("current");
    hub.rules[`/${A}`] = hub.rules[`/${A}/items/record-1`] = () => answer;
    await reader.open("record-1");
    await reader.check();
    expect(reader.get()).toMatchObject({ away: true, newer: false });
    expect([text(reader, "current"), text(reader, "record-1")]).toEqual(["current of Tides in v1", "failed"]);
    hub.rules = {};
    await reader.open("record-1");
    await reader.check();
    expect([text(reader, "record-1"), reader.get().away]).toEqual(["record-1 of Tides in v1", false]);
  });

  it("can be asked again from the start", async () => {
    const { hub, reader } = setup();
    hub.rules[""] = () => ({ body: "<html>" });
    await reader.start();
    expect(reader.get().phase).toBe("failed");
    hub.rules = {};
    await reader.start();
    expect(reader.get().phase).toBe("ready");
  });
});

describe("what the page shows", () => {
  it("has the labels of records, the times and the reason for an old copy", async () => {
    const { hub, reader } = setup();
    hub.overviews[A] = overview(A, "Tides", { omitted: 2 }, { reason: "away", since: NOW - 1_800_000 });
    await reader.start();
    const page = html(reader);
    for (const words of ["Confirmed.", "Correct for air pressure", "Major", "<s>Use the south gauge</s>", "Significance not set", "Superseded", "14:00", "14:30", "No recent word from the laptop", "left 2 files out"]) expect(page).toContain(words);
    const notes = html(reader, "Notes");
    for (const words of ["Tentative.", "Cold nights", "Untitled note"]) expect(notes).toContain(words);
    expect(notes).not.toContain("Confirmed.");
  });

  it("says so when there is no project, no copy or nothing in it", async () => {
    const none = setup();
    none.hub.versions = {};
    await none.reader.start();
    expect(html(none.reader)).toContain("There is no project for this phone.");
    const bare = setup();
    bare.hub.overviews[A] = overview(A, "Tides", { current: false, records: [], notes: [] });
    await bare.reader.start();
    expect(html(bare.reader)).toContain("This copy has no records.");
    expect(html(bare.reader, "Notes")).toContain("This copy has no Notes.");
  });
});

it("its own files use no storage, no stream, no invented data and no shared client", () => {
  const dir = join(import.meta.dirname, "../web/src/phoneResearch");
  const files = readdirSync(dir).filter((f) => /\.tsx?$/.test(f));
  expect(files.length).toBeGreaterThan(3);
  for (const file of files) expect(readFileSync(join(dir, file), "utf8"), file).not.toMatch(/localStorage|sessionStorage|indexedDB|document\.cookie|serviceWorker|EventSource|WebSocket|BroadcastChannel|fixture|preview|outbox|\/api\.ts/);
});
