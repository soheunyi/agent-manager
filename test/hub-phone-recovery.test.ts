// What the phone view keeps when the page is loaded again, and whose words it refuses. Invented data only.

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { HubPhone } from "../web/src/hubPhone/HubPhone.tsx";
import { NOW, projectsOf, type Scene } from "../web/src/hubPhone/fixtures.ts";
import { createOutbox, type Outbox, type Outgoing, type SendResult } from "../web/src/hubPhone/outbox.ts";
import { createPreviewStore } from "../web/src/hubPhone/previewStore.ts";
import type { RecoveryStore, Saved } from "../web/src/hubPhone/recovery.ts";

const P = "gauges";
const soon = () => new Promise((ok) => setTimeout(ok, 0));
const tabStorage = () => {
  const kept = new Map<string, string>();
  return { kept, getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v), removeItem: (k: string) => void kept.delete(k) };
};
const never = (): Promise<SendResult> => new Promise(() => {});

/** One browser tab. `load` opens the page in it, again and again, each time with nothing but what was saved. */
function tab(store: RecoveryStore = createPreviewStore(tabStorage(), "test")) {
  const sent: Outgoing[] = [];
  let n = 0;
  return {
    sent,
    store,
    async load(answer: (m: Outgoing) => Promise<SendResult> = async () => "accepted", ownerId = "owner-a", projectId = P) {
      const outbox = createOutbox((m) => (sent.push(m), answer(m)), () => `id${++n}`, { ownerId, store });
      await outbox.open(projectId);
      return outbox;
    },
  };
}
const see = (outbox: Outbox, scene: Scene = "first"): string =>
  renderToStaticMarkup(createElement(HubPhone, { projects: projectsOf(scene), now: NOW, outbox, startTab: "Conversation" }));
const button = (html: string, words: string): string => html.match(new RegExp(`<button[^>]*>${words}</button>`))?.[0] ?? "";

describe("a reload", () => {
  it("keeps an unsent draft and sends nothing", async () => {
    const t = tab();
    (await t.load()).write(P, "Half a thou");
    await soon();
    const again = await t.load();
    expect(again.of(P)).toMatchObject({ draft: "Half a thou", sending: false, note: null, unclear: false });
    expect(see(again)).toContain("Nothing is running");
    await soon();
    expect(t.sent).toEqual([]);
  });

  it("after a lost answer says so, sends nothing by itself, and tries again only as the same message", async () => {
    const t = tab();
    const first = await t.load(never);
    first.write(P, "Is the drift gone?");
    void first.submit(P, true);
    await soon();
    expect(first.of(P).sending).toBe(true);

    for (let i = 0; i < 3; i++) {
      const again = await t.load();
      expect(again.of(P)).toMatchObject({ draft: "Is the drift gone?", sending: false, unclear: true, note: expect.stringContaining("It is not known whether this arrived") });
      expect(see(again)).toContain("The assistant may have started");
      expect(see(again)).not.toContain("Nothing is running");
    }
    await soon();
    expect(t.sent).toHaveLength(1);

    const last = await t.load();
    await last.submit(P, true);
    expect(t.sent[1]).toEqual(t.sent[0]);
    await soon();
    expect((await t.load()).of(P)).toMatchObject({ draft: "", unclear: false });
  });

  it("saves a message before it goes out, and sends nothing when that fails", async () => {
    const order: string[] = [];
    let full = false;
    const store: RecoveryStore = {
      load: async () => null,
      save: async (_scope, saved) => {
        await soon();
        if (full) throw new Error("no room");
        order.push(`saved ${saved?.messages.map((m) => m.id).join() ?? "nothing"}`);
      },
    };
    const outbox = createOutbox(async (m) => (order.push(`sent ${m.id}`), "accepted"), () => "id1", { ownerId: "owner-a", store });
    await outbox.open(P);
    outbox.write(P, "Hello");
    await new Promise((ok) => setTimeout(ok, 10));
    full = true;
    await outbox.submit(P, true);
    expect(order).toEqual(["saved "]);
    expect(outbox.of(P)).toMatchObject({ draft: "Hello", sending: false, unclear: false, unsaved: true, note: expect.stringContaining("could not be saved first") });
    expect(see(outbox)).toContain("This draft is not saved. A reload would lose it.");
    full = false;
    await outbox.submit(P, true);
    expect(order.slice(1, 3)).toEqual(["saved id1", "sent id1"]);
    await new Promise((ok) => setTimeout(ok, 10));
    expect(order.at(-1)).toBe("saved nothing");
    expect(outbox.of(P).unsaved).toBe(false);
  });

  it("settles a message that the conversation already shows, before or after the draft is back", async () => {
    for (const early of [true, false]) {
      const t = tab();
      const first = await t.load(never);
      first.write(P, "Is the drift gone?");
      void first.submit(P, true);
      await soon();
      const again = createOutbox(async () => "accepted", undefined, { ownerId: "owner-a", store: t.store });
      if (early) again.arrived(P, ["id1"]);
      await again.open(P);
      if (!early) again.arrived(P, ["id1"]);
      expect(again.of(P)).toMatchObject({ draft: "", unclear: false, note: null });
      await soon();
      expect((await t.load()).of(P)).toMatchObject({ draft: "", unclear: false });
      expect(t.sent).toHaveLength(1);
    }
  });

  it("does not bring words back as a new draft when the conversation showed them before the answer came", async () => {
    const t = tab();
    const first = await t.load(never);
    first.write(P, "Is the drift gone?");
    void first.submit(P, true);
    await soon();
    first.arrived(P, ["id1"]);
    await soon();
    expect((await t.load()).of(P)).toMatchObject({ draft: "", unclear: false, earlier: undefined });
  });

  it("does not keep a message that was surely refused, only its words", async () => {
    const t = tab();
    const first = await t.load(async () => "refused");
    first.write(P, "Hello");
    await first.submit(P, true);
    await soon();
    expect((await t.load()).of(P)).toMatchObject({ draft: "Hello", unclear: false, note: null });
  });
});

describe("a first message that may have arrived", () => {
  const afterLoss = async () => {
    const t = tab();
    const first = await t.load(never);
    first.write(P, "Is the drift gone?");
    void first.submit(P, true);
    await soon();
    const again = await t.load();
    again.write(P, "Something new");
    return { t, again };
  };

  it("lets no other words start a second assistant, also after one more reload", async () => {
    const { t, again } = await afterLoss();
    await again.submit(P, true);
    await soon();
    const later = await t.load();
    await later.submit(P, true);
    expect(t.sent).toHaveLength(1);
    expect(later.of(P)).toMatchObject({ draft: "Something new", earlier: "Is the drift gone?" });
    const html = see(later);
    expect(html).toContain("The assistant may have started");
    expect(button(html, "Send and start assistant")).toContain("disabled");
    expect(button(html, "Try the earlier message again")).not.toContain("disabled");
  });

  it("can be tried again as itself, and the newer draft stays", async () => {
    const { t, again } = await afterLoss();
    await again.retry(P);
    expect(t.sent).toHaveLength(2);
    expect(t.sent[1]).toEqual(t.sent[0]);
    expect(again.of(P)).toMatchObject({ draft: "Something new", earlier: undefined, unclear: false, note: null });
    await soon();
    expect((await t.load()).of(P)).toMatchObject({ draft: "Something new", earlier: undefined });
  });
});

describe("while Main takes over and after it did", () => {
  it("brings an unsent draft back, to copy and not to send", async () => {
    const t = tab();
    (await t.load()).write(P, "One more thing");
    await soon();
    for (const scene of ["returning", "returned"] as const) {
      const html = see(await t.load(), scene);
      expect(html).toContain("One more thing");
      expect(html).toContain("Your unsent words are kept here to copy.");
      expect(html).toMatch(/<textarea[^>]*readOnly/i);
      expect(html).not.toContain('type="submit"');
    }
    expect(t.sent).toEqual([]);
  });

  it("names a message that may have arrived, without a way to send it", async () => {
    const t = tab();
    const first = await t.load(never);
    first.write(P, "Is the drift gone?");
    void first.submit(P, false);
    await soon();
    const again = await t.load();
    again.write(P, "Something new");
    const html = see(again, "returned");
    expect(html).toContain("It is not known whether this earlier message arrived:");
    expect(html).toContain("Is the drift gone?");
    expect(html).not.toContain("Try the earlier message again");
  });
});

describe("whose words", () => {
  it("never reach another owner or project in the same tab", async () => {
    const t = tab();
    const mine = await t.load(never);
    mine.write(P, "Only for me");
    void mine.submit(P, true);
    await soon();
    const empty = { draft: "", unclear: false, earlier: undefined, note: null };
    expect((await t.load(undefined, "owner-b")).of(P)).toMatchObject(empty);
    expect((await t.load(undefined, "owner-a", "ovens")).of("ovens")).toMatchObject(empty);
    expect((await t.load()).of(P)).toMatchObject({ draft: "Only for me", unclear: true });
  });

  it("stay with their owner when the answer comes after someone else signed in", async () => {
    const t = tab();
    let answer!: (r: SendResult) => void;
    const mine = await t.load(() => new Promise((ok) => (answer = ok)));
    mine.write(P, "Only for me");
    void mine.submit(P, true);
    await soon();
    const theirs = await t.load(undefined, "owner-b");
    theirs.write(P, "Theirs");
    answer("unknown");
    await soon();
    expect(theirs.of(P)).toMatchObject({ draft: "Theirs", unclear: false });
    expect((await t.load(undefined, "owner-b")).of(P)).toMatchObject({ draft: "Theirs", unclear: false });
  });

  it("are not mixed up by IDs that look alike when joined", async () => {
    const t = tab();
    (await t.load(undefined, 'a","b', "c")).write("c", "Mine");
    await soon();
    expect((await t.load(undefined, "a", 'b","c')).of('b","c').draft).toBe("");
  });

  const good: Saved = { ownerId: "owner-a", projectId: P, draft: "Secret words", messages: [] };
  it.each([
    ["another owner", { ...good, ownerId: "owner-b" }],
    ["another project", { ...good, projectId: "ovens" }],
    ["no owner", { ...good, ownerId: undefined }],
    ["a message without an ID", { ...good, messages: [{ id: "", text: "Secret words", first: true }] }],
    ["something else", "Secret words"],
  ])("are refused when the store answers with those of %s", async (_name, raw) => {
    const save = vi.fn(async () => {});
    const t = tab({ load: async () => raw, save });
    const outbox = await t.load();
    expect(outbox.of(P)).toMatchObject({ draft: "", saved: "failed" });
    const html = see(outbox);
    expect(html).not.toContain("Secret words");
    expect(html).not.toContain("Nothing is running");
    expect(button(html, "Send and start assistant")).toContain("disabled");
    // What nobody could read is not overwritten, and nothing goes out.
    outbox.write(P, "New");
    await outbox.submit(P, true);
    expect([save.mock.calls.length, t.sent.length, outbox.of(P).draft]).toEqual([0, 0, ""]);
  });
});

describe("a slow or failing store", () => {
  it("lets nothing be written or sent before the saved draft is back", async () => {
    let loaded!: (v: unknown) => void;
    const t = tab({ load: () => new Promise((ok) => (loaded = ok)), save: async () => {} });
    const outbox = createOutbox(async () => "accepted", undefined, { ownerId: "owner-a", store: t.store });
    expect(see(outbox)).toContain("Loading your draft…");
    void outbox.open(P);
    outbox.write(P, "Too early");
    await outbox.submit(P, true);
    loaded({ ownerId: "owner-a", projectId: P, draft: "From before", messages: [] });
    await soon();
    expect(outbox.of(P).draft).toBe("From before");
  });

  it("can be asked again after it failed", async () => {
    const load = vi.fn<RecoveryStore["load"]>().mockRejectedValueOnce(new Error("offline")).mockResolvedValue({ ownerId: "owner-a", projectId: P, draft: "From before", messages: [] });
    const outbox = await tab({ load, save: async () => {} }).load();
    expect(button(see(outbox), "Load again")).not.toBe("");
    await outbox.open(P);
    await outbox.open(P);
    expect(outbox.of(P)).toMatchObject({ draft: "From before", saved: undefined });
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("keeps the newest draft, although an older one takes longer to save", async () => {
    const waits = [20, 0];
    let kept: Saved | null = null;
    const outbox = await tab({ load: async () => null, save: async (_s, saved) => { await new Promise((ok) => setTimeout(ok, waits.shift())); kept = saved; } }).load();
    outbox.write(P, "Old");
    outbox.write(P, "Old and new");
    await new Promise((ok) => setTimeout(ok, 50));
    expect(kept).toMatchObject({ draft: "Old and new" });
  });
});

it("browser storage is used by the preview alone", () => {
  const dir = join(import.meta.dirname, "../web/src/hubPhone");
  const using = (pattern: RegExp) => readdirSync(dir).filter((f) => pattern.test(readFileSync(join(dir, f), "utf8"))).sort();
  expect(using(/localStorage|indexedDB|document\.cookie|caches\./)).toEqual([]);
  expect(using(/sessionStorage/)).toEqual(["preview.tsx"]);
  expect(using(/from "\.\/previewStore\.ts"/)).toEqual(["preview.tsx"]);
});
