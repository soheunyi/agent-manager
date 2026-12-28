import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ReactFlowProps } from "@xyflow/react";
import { createElement, type ComponentType, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AtlasMap, AtlasNote, AtlasRecord, AtlasView } from "../shared/projectAtlas.ts";
import { readSource, sourcePath } from "../server/researchMap.ts";
import { validateFixtureDataset } from "../web/src/fixtureMode.ts";
import { answerAtlas, buildResearchDataset } from "../web/src/fixtures/researchFixtures.ts";
import { FileReader, Prose } from "../web/src/overview/Prose.tsx";
import { insideProject, movedNote, newId, newNote, noteName, noteParts, READABLE, recordAt, relatedTo, sameMap, tableOf, withNote, withoutNote } from "../web/src/research/notes.ts";
import { switchProject } from "../web/src/research/ProjectSheet.tsx";
import { refFor, refWithin } from "../web/src/research/Reader.tsx";
import { ResearchMap, SaveLine } from "../web/src/research/ResearchMap.tsx";
import { ResearchStore, useResearch, type ResearchApi } from "../web/src/research/store.ts";

const note = (id: string, text = id, more: Partial<AtlasNote> = {}): AtlasNote => ({ ...newNote(id, 0, 0), text, ...more });
const record = (name: string, more: Partial<AtlasRecord> = {}): AtlasRecord => ({ name, title: name, date: "2026-12-01", significance: "standard", superseded: false, related: [], body: "", ...more });
const failed = (status: number) => Object.assign(new Error(`answer ${status}`), { status });
type Ready = Extract<AtlasView, { state: "ready" }>;

/** A server with one map that can be changed from outside. */
function serverWith(notes: AtlasNote[], root = "/work/a") {
  const at: { view: AtlasView; next: number; fail: number | null; lose: boolean } = {
    view: { state: "ready", root, project: "a", revision: "r1", map: { notes, edges: [] }, records: [], skipped: [], links: [] }, next: 2, fail: null, lose: false,
  };
  const api: ResearchApi = {
    load: vi.fn(async () => structuredClone(at.view)),
    save: vi.fn(async (_ws, body) => {
      if (at.fail) throw failed(at.fail);
      const view = at.view as Ready;
      if (body.root !== view.root || body.revision !== view.revision) throw failed(409);
      Object.assign(view, { map: structuredClone(body.map), revision: `r${at.next++}` });
      if (at.lose) {
        at.lose = false;
        throw failed(409);
      }
      return { revision: view.revision };
    }),
    link: vi.fn(async (_ws, { root: shown, noteId, place, on }) => {
      const view = at.view as Ready;
      if (shown !== view.root) throw failed(409);
      if (on) view.links.push({ noteId, place });
      else view.links = view.links.filter((l) => l.noteId !== noteId || l.place !== place);
      return { links: [...view.links] };
    }),
  };
  return { at, api, map: () => (at.view as Ready).map };
}
const settled = async (store: ResearchStore) => {
  for (let i = 0; i < 6; i++) await store.save();
};

afterEach(() => vi.unstubAllGlobals());

describe("notes of the research map", () => {
  it("takes the first line as the title, and a text that begins with a list as text", () => {
    expect(noteParts("One\nTwo")).toMatchObject({ title: "One", large: false, rest: "Two" });
    expect(noteParts("# Big\nTwo")).toMatchObject({ title: "Big", large: true });
    expect(noteParts("- a\n- b").title).toBeNull();
    expect(noteName(note("a", "# Big **one**\nmore"))).toBe("Big one");
  });

  it("quotes a note after the words that are already there, once", () => {
    const once = withNote("mine", note("a", "One\nTwo"));
    expect(once).toBe("mine\n\n> One\n> Two\n\n");
    expect(withNote(once, note("a", "One\nTwo"))).toBe(once);
    expect(withNote("", note("a", "One"))).toBe("> One\n\n");
    for (const longer of ["One two", "One\nTwo", "Zero\nOne"]) {
      const draft = withNote("", note("b", longer));
      expect(withNote(draft, note("a", "One"))).toBe(`${draft.trimEnd()}\n\n> One\n\n`);
    }
  });

  it("moves a group together and takes the lines of a deleted note along", () => {
    const map: AtlasMap = { notes: [note("a", "a", { group: "g" }), note("b", "b", { group: "g", x: 10 }), note("c")], edges: [{ from: "a", to: "c" }, { from: "b", to: "c" }] };
    expect(movedNote(map, "a", 5, 7).notes.map((n) => [n.x, n.y])).toEqual([[5, 7], [15, 7], [0, 0]]);
    expect(withoutNote(map, "a")).toMatchObject({ notes: [{ id: "b" }, { id: "c" }], edges: [{ from: "b", to: "c" }] });
  });

  it("compares maps by what they hold", () => {
    const a = note("a");
    const turned = Object.fromEntries(Object.entries(a).reverse()) as unknown as AtlasNote;
    expect(sameMap({ notes: [a], edges: [] }, { edges: [], notes: [turned] })).toBe(true);
    expect(sameMap({ notes: [a], edges: [] }, { notes: [{ ...a, x: 1 }], edges: [] })).toBe(false);
  });

  it("reads a table with quoted cells", () => {
    expect(tableOf('a,b\n"x, y","say ""hi"""\n', ",")).toEqual([["a", "b"], ["x, y", 'say "hi"']]);
  });
});

describe("links to the project", () => {
  it("stays inside the project folder", () => {
    expect(insideProject("/work/a", "", "/work/a/x/y.md")).toBe("x/y.md");
    expect(insideProject("/work/a", "notes", "../x.md")).toBe("x.md");
    expect(insideProject("/work/a", "", "../b/x.md")).toBeNull();
    expect(insideProject("/work/a", "", "/work/ab/x.md")).toBeNull();
  });

  it("opens records and readable files here and leaves the rest to their own app", () => {
    const store = new ResearchStore("w", serverWith([]).api);
    store.set({ state: "ready", root: "/work/a", records: [record("2026-12-01_gate.md")] });
    const at = store.get();
    expect(refFor(at, "", "project-history/2026-12-01_gate.md")).toEqual({ kind: "record", name: "2026-12-01_gate.md" });
    expect(refFor(at, "", "/work/a/results/t.csv")).toEqual({ kind: "source", path: "results/t.csv" });
    expect(refFor(at, "", "/work/a/paper.pdf")).toBeNull();
    expect(refFor(at, "", "/elsewhere/t.csv")).toBeNull();
    store.set({ state: "unavailable" });
    expect(refFor(store.get(), "", "/work/a/results/t.csv")).toBeNull();
  });

  it("reads here only what the server gives it", async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "am-atlas-page-")));
    try {
      for (const kind of READABLE) {
        fs.writeFileSync(path.join(root, `x.${kind}`), "x");
        const source = await readSource(root, await sourcePath(root, `x.${kind}`, null));
        expect([kind, source.kind]).toEqual([kind, /^(?:png|jpe?g|gif|webp)$/.test(kind) ? "image" : "text"]);
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
    const store = new ResearchStore("w", serverWith([]).api);
    store.set({ state: "ready", root: "/work/a" });
    expect(refFor(store.get(), "", "/work/a/figure.SVG")).toBeNull();
    expect(refFor(store.get(), "", "/work/a/figure.PNG")).toEqual({ kind: "source", path: "figure.PNG" });
  });

  it("follows a link that is written in the project from where it stands", () => {
    const store = new ResearchStore("w", serverWith([]).api);
    expect(refWithin(store.get(), "", "results/t.csv")).toBeNull();
    store.set({ state: "ready", root: "/work/a", records: [record("2026-12-01_gate.md")] });
    const at = store.get();
    expect(refWithin(at, "", "project-history/2026-12-01_gate.md")).toEqual({ kind: "record", name: "2026-12-01_gate.md" });
    expect(refWithin(at, "", "results/t.csv")).toEqual({ kind: "source", path: "results/t.csv" });
    expect(refWithin(at, "", "paper/draft.pdf")).toEqual({ kind: "source", path: "paper/draft.pdf" });
    expect(refWithin(at, "notes", "../results/t.csv")).toEqual({ kind: "source", path: "results/t.csv" });
    expect(refWithin(at, "project-history", "../results/t.csv", true)).toEqual({ kind: "source", path: "../results/t.csv", from: "record" });
    expect(refWithin(at, "", "/work/a/paper/draft.pdf")).toBeNull();
    expect(refWithin(at, "", "../b/t.csv")).toBeNull();
  });

  it("names each related record once, and never the record itself", () => {
    const old = record("2026-11-01_[superseded]_gate.md", { superseded: true, related: ["2026-12-01_new.md"] });
    const now = record("2026-12-01_new.md", { related: ["2026-11-01_gate.md", "2026-11-01_[superseded]_gate.md", "2026-12-01_new.md", "2026-01-01_gone.md"] });
    const citing = record("2026-12-05_next.md", { related: ["2026-12-01_new.md", "2026-12-01_new.md"] });
    expect(relatedTo([citing, now, old], now)).toEqual([old, citing]);
  });

  it("names a new note also where the browser gives no UUID", () => {
    vi.stubGlobal("crypto", { getRandomValues: (bytes: Uint8Array) => bytes.fill(10) });
    expect(newId()).toBe("0a".repeat(16));
    vi.unstubAllGlobals();
    expect(newId()).not.toBe(newId());
  });

  it("finds a record under the name it had before it was superseded", () => {
    const now = record("2026-12-01_[superseded]_gate.md", { superseded: true });
    expect(recordAt([now], "2026-12-01_gate.md")).toBe(now);
  });

  it("asks the page about every file link, with the chat that wrote it", () => {
    const asked = vi.fn(() => null);
    renderToStaticMarkup(createElement(FileReader.Provider, { value: asked }, createElement(Prose, { source: "[t](/work/a/t.csv)", by: "chat-1" })));
    expect(asked).toHaveBeenCalledWith("/work/a/t.csv", "chat-1");
  });
});

describe("the page's copy of a research project", () => {
  it("saves each change once, in order, with the folder it belongs to", async () => {
    const { api, map } = serverWith([note("a")]);
    const store = new ResearchStore("w", api);
    await store.load();
    store.move("a", 5, 6);
    store.addNote(newNote("b", 1, 1));
    store.finish("b", "  New  ");
    await settled(store);
    expect(map().notes.map((n) => [n.id, n.text, n.x])).toEqual([["a", "a", 5], ["b", "New", 1]]);
    expect(store.get().saving).toBe("saved");
    expect(vi.mocked(api.save).mock.calls.every(([, body]) => body.root === "/work/a")).toBe(true);
  });

  it("leaves nothing behind for a new note without words, and keeps the text of an emptied one", async () => {
    const { api } = serverWith([note("a", "words")]);
    const store = new ResearchStore("w", api);
    await store.load();
    store.addNote(newNote("b", 1, 1));
    store.finish("b", "  ");
    store.finish("a", "  ");
    await settled(store);
    expect(store.get()).toMatchObject({ fresh: null, selected: null, map: { notes: [{ text: "words" }] } });
    expect(api.save).not.toHaveBeenCalled();
  });

  it.each([500, 503])("keeps an edit that got a %i and saves it on the next try", async (status) => {
    const { at, api, map } = serverWith([note("a")]);
    const store = new ResearchStore("w", api);
    await store.load();
    at.fail = status;
    store.move("a", 9, 9);
    await settled(store);
    expect(store.get()).toMatchObject({ saving: "failed", map: { notes: [{ x: 9 }] } });
    await store.load();
    expect(store.get().map.notes[0]!.x).toBe(9);
    at.fail = null;
    await store.save();
    expect(map().notes[0]!.x).toBe(9);
    expect(store.unsaved).toBe(false);
  });

  it("writes nothing over a map that another window saved, until the user has chosen", async () => {
    const { at, api, map } = serverWith([note("a")]);
    const store = new ResearchStore("w", api);
    await store.load();
    Object.assign(at.view, { revision: "r9", map: { notes: [note("a", "theirs")], edges: [] } });
    store.finish("a", "mine");
    await settled(store);
    store.move("a", 3, 3);
    await settled(store);
    expect(store.get()).toMatchObject({ saving: "changed", map: { notes: [{ text: "mine" }] } });
    expect(map().notes[0]!.text).toBe("theirs");
    await store.takeNewer();
    expect(store.get()).toMatchObject({ saving: "saved", canUndo: false, map: { notes: [{ text: "theirs" }] } });
  });

  // The page looks at the server every minute and on every return to its window, also while the user writes.
  describe.each([["is changed", [note("a", "theirs")]], ["is deleted", [] as AtlasNote[]]])("a note that %s in another window while it is open here", (_name, theirs) => {
    const open = async () => {
      const server = serverWith([note("a", "original"), note("b")]);
      const store = new ResearchStore("w", server.api);
      await store.load();
      store.set({ selected: "a", editing: "a" });
      Object.assign(server.at.view, { revision: "r9", map: { notes: [...theirs, note("b")], edges: [] } });
      await store.load();
      await store.load();
      return { ...server, store };
    };

    it("keeps both texts apart when something was typed", async () => {
      const { api, map, store } = await open();
      expect(store.get()).toMatchObject({ saving: "changed", editing: "a" });
      store.finish("a", "local");
      store.move("b", 5, 5);
      await settled(store);
      await store.load();
      expect(map().notes).toEqual([...theirs, note("b")]);
      expect(store.get()).toMatchObject({ saving: "changed", map: { notes: [{ text: "local" }, { x: 5 }] } });
      expect(api.save).not.toHaveBeenCalled();
      await store.takeNewer();
      expect(store.get()).toMatchObject({ saving: "saved", map: { notes: [...theirs, note("b")] } });
    });

    it("shows the other version once it closes, when nothing was typed", async () => {
      const { api, map, store } = await open();
      store.finish("a", "original");
      await vi.waitFor(() => expect(store.get()).toMatchObject({ saving: "saved", editing: null, map: { notes: [...theirs, note("b")] } }));
      await settled(store);
      expect(map().notes).toEqual([...theirs, note("b")]);
      expect(api.save).not.toHaveBeenCalled();
    });
  });

  it("takes changes to other notes in while one is being written, and saves both", async () => {
    const { at, api, map } = serverWith([note("a", "original"), note("b")]);
    const store = new ResearchStore("w", api);
    await store.load();
    store.set({ editing: "a" });
    Object.assign(at.view, { revision: "r9", map: { notes: [note("a", "original", { x: 7 }), note("b", "theirs")], edges: [] } });
    await store.load();
    expect(store.get()).toMatchObject({ saving: "saved", editing: "a" });
    store.finish("a", "local");
    await settled(store);
    expect(map().notes.map((n) => [n.text, n.x])).toEqual([["local", 7], ["theirs", 0]]);
  });

  it("finds a change made elsewhere when a save under way fails", async () => {
    const { at, api, map } = serverWith([note("a", "original"), note("b")]);
    const store = new ResearchStore("w", api);
    await store.load();
    store.set({ editing: "a" });
    let answer = () => {};
    vi.mocked(api.save).mockImplementationOnce(() => new Promise((_, reject) => (answer = () => reject(failed(503)))));
    store.move("b", 5, 5);
    Object.assign(at.view, { revision: "r9", map: { notes: [note("a", "theirs"), note("b")], edges: [] } });
    await store.load();
    expect(store.get().saving).toBe("saving");
    answer();
    await settled(store);
    expect(store.get().saving).toBe("changed");
    store.finish("a", "local");
    await settled(store);
    expect(map().notes[0]!.text).toBe("theirs");
    expect(store.get()).toMatchObject({ saving: "changed", map: { notes: [{ text: "local" }, { x: 5 }] } });
  });

  it("knows its own save again when only the answer was lost", async () => {
    const { at, api } = serverWith([note("a")]);
    const store = new ResearchStore("w", api);
    await store.load();
    at.lose = true;
    store.move("a", 4, 4);
    await settled(store);
    expect(store.get().saving).toBe("saved");
  });

  it.each<[string, AtlasView]>([
    ["another project", { state: "ready", root: "/work/b", project: "b", revision: "new", map: { notes: [], edges: [] }, records: [], skipped: [], links: [] }],
    ["no project", { state: "off" }],
  ])("never saves a note into a project chosen in another window: %s", async (_name, view) => {
    const { at, api } = serverWith([]);
    (at.view as Ready).revision = "new";
    const store = new ResearchStore("w", api);
    await store.load();
    at.view = view;
    store.addNote(newNote("n", 0, 0));
    await store.load();
    store.finish("n", "about a");
    await settled(store);
    expect(store.get()).toMatchObject({ saving: "moved", root: "/work/a", map: { notes: [{ text: "about a" }] } });
    if (at.view.state === "ready") expect(at.view.map.notes).toEqual([]);
    await store.takeNewer();
    expect(store.get()).toMatchObject({ saving: "saved", state: view.state, map: { notes: [] } });
  });

  it("follows a project chosen in another window when nothing is unsaved", async () => {
    const { at, api } = serverWith([note("a")]);
    const store = new ResearchStore("w", api);
    await store.load();
    store.read({ kind: "index", noteId: null });
    at.view = { ...(at.view as Ready), root: "/work/b", project: "b" };
    await store.load();
    expect(store.get()).toMatchObject({ project: "b", reading: [] });
  });

  it("keeps the map while the folder is away", async () => {
    const { at, api } = serverWith([note("a")]);
    const store = new ResearchStore("w", api);
    await store.load();
    const there = at.view;
    at.view = { state: "unavailable", root: "/work/a", reason: "the folder is gone" };
    await store.load();
    expect(store.get()).toMatchObject({ state: "unavailable", reason: "the folder is gone" });
    at.view = there;
    await store.load();
    expect(store.get()).toMatchObject({ state: "ready", map: { notes: [{ id: "a" }] } });
  });

  it("asks for the links again when a deleted note comes back", async () => {
    const { at, api } = serverWith([note("a")]);
    const store = new ResearchStore("w", api);
    await store.load();
    store.remove("a");
    await settled(store);
    (at.view as Ready).links = [{ noteId: "a", place: "idea" }];
    store.undo();
    await settled(store);
    await vi.waitFor(() => expect(store.get().links).toEqual([{ noteId: "a", place: "idea" }]));
  });

  it("links a note to a place once the server has the note, and says when it could not", async () => {
    const { at, api } = serverWith([]);
    const store = new ResearchStore("w", api);
    await store.load();
    store.addNote(newNote("n", 0, 0));
    store.finish("n", "text");
    await store.link("n", "idea-1", true);
    expect(store.get().links).toEqual([{ noteId: "n", place: "idea-1" }]);
    expect(vi.mocked(api.save).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(api.link).mock.invocationCallOrder[0]!);
    at.view = { ...(at.view as Ready), root: "/work/b", links: [] };
    await expect(store.link("n", "idea-1", false)).rejects.toThrow("409");
    expect(store.get().root).toBe("/work/b");
  });

  it("does not link while the user has to choose between two maps", async () => {
    const { at, api } = serverWith([note("a"), note("b")]);
    const store = new ResearchStore("w", api);
    await store.load();
    Object.assign(at.view, { revision: "r9" });
    store.move("a", 5, 5);
    await settled(store);
    expect(store.get().saving).toBe("changed");
    await expect(store.link("b", "idea-1", true)).rejects.toThrow("Not linked");
    expect(api.link).not.toHaveBeenCalled();
  });

  it("keeps the links of a project apart from a late answer about the one before", async () => {
    const { at, api } = serverWith([note("a")]);
    const store = new ResearchStore("w", api);
    await store.load();
    let answer = () => {};
    vi.mocked(api.link).mockImplementationOnce(() => new Promise((resolve) => (answer = () => resolve({ links: [{ noteId: "a", place: "old" }] }))));
    const linking = store.link("a", "old", true);
    await settled(store);
    store.take({ ...(at.view as Ready), root: "/work/b", links: [{ noteId: "a", place: "new" }] });
    answer();
    await linking;
    expect(store.get().links).toEqual([{ noteId: "a", place: "new" }]);
  });

  it("sends one link at a time, so that no older answer comes last", async () => {
    const { api } = serverWith([note("a")]);
    const store = new ResearchStore("w", api);
    await store.load();
    const answers: (() => void)[] = [];
    const places: string[] = [];
    vi.mocked(api.link).mockImplementation((_ws, { noteId, place }) => {
      places.push(place);
      const links = places.map((p) => ({ noteId, place: p }));
      return new Promise((resolve) => answers.push(() => resolve({ links })));
    });
    const both = [store.link("a", "one", true), store.link("a", "two", true)];
    await settled(store);
    expect(places).toEqual(["one"]);
    answers[0]!();
    await both[0];
    await settled(store);
    answers[1]!();
    await both[1];
    expect(store.get().links.map((l) => l.place)).toEqual(["one", "two"]);
  });

  it("links the next note also after a link that failed, and none in another project", async () => {
    const { at, api } = serverWith([note("a")]);
    const store = new ResearchStore("w", api);
    await store.load();
    vi.mocked(api.link).mockRejectedValueOnce(failed(500));
    const first = store.link("a", "one", true);
    const second = store.link("a", "two", true);
    await expect(first).rejects.toThrow();
    await second;
    expect(store.get().links.map((l) => l.place)).toEqual(["two"]);
    const late = store.link("a", "three", true);
    store.take({ ...(at.view as Ready), root: "/work/b", links: [] });
    await late;
    expect(vi.mocked(api.link).mock.calls.map(([, body]) => body.place)).toEqual(["one", "two"]);
  });

  it("does not go back to the project before for a look that began there", async () => {
    const { at, api } = serverWith([note("a")]);
    const store = new ResearchStore("w", api);
    await store.load();
    const before = structuredClone(at.view);
    let answer = () => {};
    vi.mocked(api.load).mockImplementationOnce(() => new Promise((resolve) => (answer = () => resolve(before))));
    const looking = store.load();
    store.take({ ...(at.view as Ready), root: "/work/b", project: "b" });
    store.set({ editing: "a" });
    answer();
    await looking;
    expect(store.get()).toMatchObject({ project: "b", saving: "saved" });
  });

  it("does not take a link back for a look that began before it", async () => {
    const { at, api } = serverWith([note("a")]);
    const store = new ResearchStore("w", api);
    await store.load();
    const before = structuredClone(at.view);
    let answer = () => {};
    vi.mocked(api.load).mockImplementationOnce(() => new Promise((resolve) => (answer = () => resolve(before))));
    const looking = store.load();
    await store.link("a", "idea-1", true);
    answer();
    await looking;
    expect(store.get().links).toHaveLength(1);
  });

  it("lets the user finish a note while the folder goes away, and keeps it", async () => {
    const { at, api } = serverWith([note("a", "original")]);
    const store = new ResearchStore("w", api);
    await store.load();
    store.set({ editing: "a" });
    const there = at.view;
    at.view = { state: "unavailable", root: "/work/a", reason: "the folder is gone" };
    await store.load();
    expect(store.get()).toMatchObject({ state: "ready", editing: "a" });
    store.finish("a", "local");
    await settled(store);
    expect(store.get()).toMatchObject({ state: "unavailable", saving: "failed", map: { notes: [{ text: "local" }] } });
    at.view = there;
    await store.load();
    await store.save();
    expect((at.view as Ready).map.notes[0]!.text).toBe("local");
  });

  /** A page with a change that another window's change keeps from being saved. */
  const inConflict = async () => {
    const { at, api } = serverWith([note("a", "original")]);
    const store = new ResearchStore("w", api);
    await store.load();
    at.view = { ...(at.view as Ready), revision: "r9", map: { notes: [note("a", "theirs")], edges: [] } };
    store.move("a", 5, 5);
    await settled(store);
    expect(store.get().saving).toBe("changed");
    return { at, api, store };
  };

  it("drops nothing for another version that cannot be read", async () => {
    const { at, store } = await inConflict();
    const theirs = at.view;
    at.view = { state: "unavailable", root: "/work/a", reason: "the folder is gone" };
    await expect(store.takeNewer()).rejects.toThrow("the folder is gone");
    expect(store.get()).toMatchObject({ saving: "changed", map: { notes: [{ text: "original", x: 5 }] } });
    expect(store.unsaved).toBe(true);
    at.view = theirs;
    await store.takeNewer();
    expect(store.get()).toMatchObject({ saving: "saved", map: { notes: [{ text: "theirs" }] } });
  });

  it("drops nothing that the user began while the other version was on its way", async () => {
    const { at, api, store } = await inConflict();
    let answer = () => {};
    const view = structuredClone(at.view);
    vi.mocked(api.load).mockImplementationOnce(() => new Promise((resolve) => (answer = () => resolve(view))));
    const taking = store.takeNewer();
    store.addNote(note("new", ""));
    answer();
    await expect(taking).rejects.toThrow("while the other version was loading");
    expect(store.get()).toMatchObject({ saving: "changed", editing: "new", fresh: { id: "new" } });
  });

  it("drops no words typed in a note that was open already", async () => {
    const { at, api, store } = await inConflict();
    store.set({ editing: "a" });
    store.typed("a", "before");
    let answer = () => {};
    const view = structuredClone(at.view);
    vi.mocked(api.load).mockImplementationOnce(() => new Promise((resolve) => (answer = () => resolve(view))));
    const taking = store.takeNewer();
    store.typed("a", "before and after");
    answer();
    await expect(taking).rejects.toThrow("while the other version was loading");
    expect(store.get()).toMatchObject({ saving: "changed", editing: "a" });
    expect(store.wordsOf(store.get().map.notes[0]!)).toBe("before and after");
  });

  it("lets the edits be saved after all when the project comes back", async () => {
    const { at, api } = serverWith([note("a", "one")]);
    const store = new ResearchStore("w", api);
    await store.load();
    const here = at.view;
    at.view = { ...(here as Ready), root: "/work/b", revision: "other" };
    store.move("a", 5, 5);
    await settled(store);
    expect(store.get().saving).toBe("moved");
    at.view = here;
    await store.load();
    expect(store.get()).toMatchObject({ root: "/work/a", saving: "failed" });
    await store.save();
    expect(store.get().saving).toBe("saved");
    expect((at.view as Ready).map.notes[0]!.x).toBe(5);
  });

  it("puts the words of an open note into its own project before it goes to another", async () => {
    const { at, api } = serverWith([note("a", "one")]);
    const store = new ResearchStore("w", api);
    await store.load();
    store.set({ editing: "a" });
    store.typed("a", "one two");
    const next: AtlasView = { ...(at.view as Ready), root: "/work/b", project: "b", revision: "b1", map: { notes: [], edges: [] } };
    const choose = vi.fn(async () => {
      expect((at.view as Ready).map.notes[0]!.text).toBe("one two");
      return next;
    });
    expect(await switchProject(store, "/work/b", choose)).toEqual({ ok: true, text: "Connected: b" });
    expect(store.get()).toMatchObject({ project: "b", saving: "saved", editing: null });
    store.addNote(note("new", ""));
    expect(await switchProject(store, null, async () => ({ state: "off" }))).toMatchObject({ ok: true });
    expect(store.get()).toMatchObject({ state: "off", fresh: null });
  });

  it("does not say that it went to a project which the page does not show", async () => {
    const { at, api } = serverWith([note("a", "one")]);
    const store = new ResearchStore("w", api);
    await store.load();
    const next: AtlasView = { ...(at.view as Ready), root: "/work/b", project: "b" };
    const during = await switchProject(store, "/work/b", async () => {
      store.addNote(note("new", ""));
      return next;
    });
    expect(during).toMatchObject({ ok: false, text: expect.stringContaining("still shows the project before") });
    expect(store.get()).toMatchObject({ root: "/work/a", saving: "moved" });
    store.finish("new", "");

    const other = new ResearchStore("w", api);
    await other.load();
    at.fail = 500;
    other.move("a", 1, 1);
    const choose = vi.fn(async () => next);
    expect(await switchProject(other, "/work/b", choose)).toEqual({ ok: false, text: "Not connected: your last change to this map is not saved yet" });
    expect(choose).not.toHaveBeenCalled();
    at.fail = 0;
    const damaged = { state: "unavailable" as const, root: "/work/b", reason: "not a map" };
    await other.save();
    expect(await switchProject(other, "/work/b", async () => damaged)).toEqual({ ok: false, text: "Connected, but the research map cannot be read: not a map" });
  });

  it("takes the other version once for two clicks", async () => {
    const { store } = await inConflict();
    await Promise.all([store.takeNewer(), store.takeNewer()]);
    expect(store.get()).toMatchObject({ saving: "saved", map: { notes: [{ text: "theirs" }] } });
  });

  it("shows the notes again when the same project is connected again", async () => {
    const { at, api } = serverWith([note("a", "kept")]);
    const store = new ResearchStore("w", api);
    await store.load();
    const view = structuredClone(at.view);
    store.take({ state: "off" });
    expect(store.get().map.notes).toEqual([]);
    store.take(view);
    expect(store.get().map.notes).toMatchObject([{ text: "kept" }]);
  });

  it("keeps nothing of the project before when the next one cannot be read", async () => {
    const { at, api } = serverWith([note("a", "first")]);
    const store = new ResearchStore("w", api);
    await store.load();
    store.set({ selected: "a" });
    store.take({ state: "unavailable", root: "/work/b", reason: "not a map" });
    expect(store.get()).toMatchObject({ state: "unavailable", root: "/work/b", map: { notes: [] }, records: [], links: [], selected: null });
    store.take({ ...(at.view as Ready), root: "/work/b", project: "b" });
    expect(store.get().map.notes).toHaveLength(1);
  });

  it("leaves the Agents map alone on a server without projects", async () => {
    const store = new ResearchStore("w", { ...serverWith([]).api, load: async () => Promise.reject(failed(404)) });
    await store.load();
    expect(store.get().state).toBe("absent");
  });

  it("looks again after a first look that failed", async () => {
    const { at, api } = serverWith([note("a")]);
    vi.mocked(api.load).mockRejectedValueOnce(new Error("no answer"));
    const store = new ResearchStore("w", api);
    await store.load();
    expect(store.get().state).toBe("loading");
    await store.load();
    expect(store.get()).toMatchObject({ state: "ready", root: (at.view as Ready).root });
  });

  it("forgets the place on the map with the project it belongs to", async () => {
    const { at, api } = serverWith([note("a")]);
    const store = new ResearchStore("w", api);
    await store.load();
    store.keepView({ x: 9, y: 9, zoom: 1 });
    await store.load();
    expect(store.kept.view).not.toBeNull();
    at.view = { ...(at.view as Ready), root: "/work/b" };
    await store.load();
    expect(store.kept.view).toBeNull();
  });
});

describe("leaving the page", () => {
  it("asks for a note that is not saved in any workstream, also one out of sight", async () => {
    vi.stubGlobal("window", new EventTarget());
    vi.resetModules();
    const fresh: { useResearch: typeof useResearch } = await import("../web/src/research/store.ts");
    const open = (ws: string) => {
      let store: ResearchStore | undefined;
      const Page = () => {
        store = fresh.useResearch(ws).store;
        return null;
      };
      renderToStaticMarkup(createElement(Page));
      return store!;
    };
    const asks = () => !window.dispatchEvent(new Event("beforeunload", { cancelable: true }));
    const first = open("one");
    expect(asks()).toBe(false);
    first.set({ map: { notes: [note("a")], edges: [] } });
    open("two");
    expect(asks()).toBe(true);
  });

  it("keeps the map on the page when the server stops knowing it while something is not saved", async () => {
    const { at, api } = serverWith([note("a", "one")]);
    const store = new ResearchStore("w", api);
    await store.load();
    const gone = () => vi.mocked(api.load).mockRejectedValueOnce(failed(404));
    store.set({ editing: "a" });
    store.typed("a", "one two");
    gone();
    await store.load();
    expect(store.get().state).toBe("ready");
    at.fail = 404;
    store.finish("a", "one two");
    await settled(store);
    gone();
    await store.load();
    expect(store.get()).toMatchObject({ state: "ready", saving: "failed", map: { notes: [{ text: "one two" }] } });
    at.fail = null;
    await store.save();
    gone();
    await store.load();
    expect(store.get().state).toBe("absent");
  });

  it("asks while an open note has words that are not in the map, and keeps them until the writing ends", async () => {
    const { at, api } = serverWith([note("a", "one")]);
    const store = new ResearchStore("w", api);
    await store.load();
    store.set({ editing: "a" });
    expect(store.atRisk).toBe(false);
    store.typed("a", "one two");
    expect(store.atRisk).toBe(true);
    // The field can go away with its page. Nothing is saved by that, and the words are there when it comes back.
    expect(store.wordsOf(store.get().map.notes[0]!)).toBe("one two");
    expect(api.save).not.toHaveBeenCalled();
    store.finish("a", "one two");
    await settled(store);
    expect(store.atRisk).toBe(false);
    expect((at.view as Ready).map.notes[0]!.text).toBe("one two");
  });

  it("does not bring back words that were given up", async () => {
    const { at, api } = serverWith([note("a", "one")]);
    const store = new ResearchStore("w", api);
    await store.load();
    const type = () => {
      store.set({ editing: "a" });
      store.typed("a", "mine");
    };
    type();
    store.remove("a");
    expect(store.atRisk).toBe(true); // the deletion itself is not saved yet
    await settled(store);
    expect(store.atRisk).toBe(false);
    store.undo();
    await settled(store);
    store.set({ editing: "a" });
    expect(store.wordsOf(store.get().map.notes[0]!)).toBe("one");
    type();
    at.view = { ...(at.view as Ready), revision: "r9", map: { notes: [note("a", "theirs")], edges: [] } };
    await store.load();
    expect(store.get().saving).toBe("changed");
    await store.takeNewer();
    store.set({ editing: "a" });
    expect(store.wordsOf(store.get().map.notes[0]!)).toBe("theirs");
    expect(store.atRisk).toBe(false);
  });
});

describe("the research map on the page", () => {
  const drawn = (store: ResearchStore) => renderToStaticMarkup(createElement(ResearchMap, {
    store, research: store.get(), places: [{ id: "w", name: "Main" }], lead: null, expanded: true, hidden: false,
    onExpanded: () => {}, onCarry: () => {}, onProject: () => {}, flash: () => {},
  }));

  it("offers nothing to do with the notes of a project that cannot be read", async () => {
    const { api } = serverWith([note("a", "Kept words")]);
    const store = new ResearchStore("w", api);
    await store.load();
    store.set({ selected: "a" });
    expect(drawn(store)).toContain("Add to message");
    store.take({ state: "unavailable", root: "/work/a", reason: "the folder is gone" });
    const html = drawn(store);
    expect(html).toContain("The folder is gone.");
    expect(html).toContain("Show the conversation");
    for (const gone of ["Add to message", "Kept words", "New note", "Delete note"]) expect(html).not.toContain(gone);
  });

  it("chooses a line, removes it, and shows the words of a field that comes back", async () => {
    let flow: ReactFlowProps = {};
    vi.resetModules();
    vi.doMock("@xyflow/react", async (original) => ({
      ...(await original<object>()),
      Handle: () => null,
      BaseEdge: () => null,
      EdgeLabelRenderer: ({ children }: { children: ReactNode }) => children,
      useInternalNode: () => ({ internals: { positionAbsolute: { x: 0, y: 0 } }, measured: { width: 1, height: 1 } }),
      ReactFlow: (props: ReactFlowProps) => {
        flow = props;
        const parts = (list: readonly object[] = [], types: object = {}) => list.map((part) => {
          const { id, type } = part as { id: string; type: string };
          return createElement((types as Record<string, ComponentType<object>>)[type]!, { key: id, ...part });
        });
        return [...parts(props.edges, props.edgeTypes), ...parts(props.nodes, props.nodeTypes)];
      },
    }));
    try {
      const fresh: { ResearchMap: typeof ResearchMap } = await import("../web/src/research/ResearchMap.tsx");
      const { at, api } = serverWith([note("a"), note("b"), note("c")]);
      const store = new ResearchStore("w", api);
      await store.load();
      store.connect("a", "b");
      store.connect("b", "c");
      const page = () => renderToStaticMarkup(createElement(fresh.ResearchMap, {
        store, research: store.get(), places: [], lead: null, expanded: false, hidden: false,
        onExpanded: () => {}, onCarry: () => {}, onProject: () => {}, flash: () => {},
      }));
      store.set({ selected: "a" });
      expect(page()).not.toContain("Remove this line");
      flow.onEdgesChange!([{ type: "select", id: flow.edges![1]!.id, selected: true }]);
      expect(store.get()).toMatchObject({ selected: null, line: { from: "b", to: "c" } });
      expect(page().split('aria-label="Remove this line"')).toHaveLength(2);
      expect(flow.edges!.map((e) => e.selected)).toEqual([false, true]);
      // React Flow reports the lines in the order of the map, so the one that is let go can come last.
      const pick = (one: number, other: number) => flow.onEdgesChange!([0, 1].map((i) => ({ type: "select" as const, id: flow.edges![i]!.id, selected: i === one })).filter((c, i) => c.selected || i === other));
      pick(0, 1);
      expect(store.get().line).toEqual({ from: "a", to: "b" });
      page();
      pick(1, 0);
      expect(store.get().line).toEqual({ from: "b", to: "c" });
      page();
      flow.onEdgesChange!([{ type: "select", id: flow.edges![1]!.id, selected: false }]);
      expect(store.get().line).toBeNull();
      store.set({ selected: "a" });
      expect(page()).not.toContain("Remove this line");
      store.disconnect("b", "c");
      await settled(store);
      expect((at.view as Ready).map.edges).toEqual([{ from: "a", to: "b" }]);
      store.undo();
      expect(store.get().map.edges).toHaveLength(2);

      store.set({ editing: "a" });
      store.typed("a", "half a thought");
      expect(page()).toContain(">half a thought</textarea>");
    } finally {
      vi.doUnmock("@xyflow/react");
      vi.resetModules();
    }
  });

  it("hands over the notes also on a page without a clipboard, or with one that refuses", async () => {
    const { at, api } = serverWith([note("a", "one"), note("b", "two")]);
    const store = new ResearchStore("w", api);
    await store.load();
    at.fail = 500;
    store.move("a", 1, 1);
    await settled(store);
    const prompt = vi.fn();
    vi.stubGlobal("window", { prompt });
    const line = SaveLine({ store, research: store.get(), flash: () => {} })!;
    const find = (el: { props: { children?: unknown; onClick?: () => void } }): (() => void) | undefined =>
      el.props.children === "Copy my notes" ? el.props.onClick : [el.props.children].flat().flatMap((c) => (c && typeof c === "object" && "props" in c ? find(c as typeof el) ?? [] : []))[0];
    for (const navigator of [{}, { clipboard: { writeText: () => Promise.reject(new Error("Not allowed")) } }]) {
      vi.stubGlobal("navigator", navigator);
      prompt.mockClear();
      find(line)!();
      await vi.waitFor(() => expect(prompt).toHaveBeenCalledWith("Copy your notes:", "one\n\n---\n\ntwo"));
    }
    // The line is still the one that was drawn before these words.
    store.finish("a", "one more");
    store.addNote(note("new", ""));
    store.typed("new", "three");
    find(line)!();
    await vi.waitFor(() => expect(prompt).toHaveBeenLastCalledWith("Copy your notes:", "one more\n\n---\n\ntwo\n\n---\n\nthree"));
  });
});

describe("the example project", () => {
  it("is valid and answers like the server", () => {
    const data = buildResearchDataset();
    expect(validateFixtureDataset(data)).toBe(true);
    const birds = data.atlas!["ws-birds"]!;
    const none = new URLSearchParams();
    expect(answerAtlas(birds, "GET", "", undefined, none)).toMatchObject({ state: "ready" });
    expect(() => answerAtlas(birds, "PUT", "/map", { root: "/else", revision: "r1", map: { notes: [], edges: [] } }, none)).toThrow();
    expect(answerAtlas(undefined, "GET", "", undefined, none)).toEqual({ state: "off" });
  });
});
