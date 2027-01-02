// A project whose notes can be read and whose history cannot: what the store keeps of it and what the pages say. Invented data only.

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { AtlasRecord, AtlasView } from "../shared/projectAtlas.ts";
import { historyAwayText, newNote } from "../web/src/research/notes.ts";
import { Reader } from "../web/src/research/Reader.tsx";
import { ResearchStore, type Ref, type ResearchApi } from "../web/src/research/store.ts";

type Ready = Extract<AtlasView, { state: "ready" }>;
const LINKED = "project-history (symbolic link or not a directory; unavailable in fallback mode)";
const RESERVED = "project-history (reserved skill folder; unavailable in fallback mode)";
const [ONE, TWO] = ["2030-04-05_tide.md", "2030-04-06_wind.md"];
const record: AtlasRecord = { name: ONE, title: "Tide", date: "2030-04-05", significance: "major", superseded: false, related: [], body: "# Tide\nHigh" };
const notes = (files: string[] = []) => [{ ...newNote("n1", 0, 0), text: "Cold nights", files, history: [`project-history/${ONE}`, `project-history/${TWO}`] }];
const view = (more: Partial<Ready> = {}): Ready =>
  ({ state: "ready", root: "/work/tides", project: "tides", revision: "r1", map: { notes: notes(), edges: [] }, records: [], skipped: [], links: [], ...more });
const away = (reason = LINKED, more: Partial<Ready> = {}) => view({ skipped: [reason], historyUnavailableReason: reason, ...more });

async function open(first: AtlasView) {
  const at = { view: first };
  const api: ResearchApi = {
    load: async () => structuredClone(at.view),
    save: async (_ws, body) => { at.view = { ...(at.view as Ready), map: body.map, revision: "r2" }; return { revision: "r2" }; },
    link: async () => ({ links: [] }),
  };
  const store = new ResearchStore("p1", api);
  await store.load();
  const page = (ref: Ref) => {
    store.set({ reading: [ref] });
    return renderToStaticMarkup(createElement(Reader, { ws: "p1", store, research: store.get(), now: Date.UTC(2030, 4, 1), placeName: () => null, onLeave: () => {}, leaveLabel: "Notes" }));
  };
  return { at, store, page };
}
const all: Ref = { kind: "index", noteId: null };
const ofNote: Ref = { kind: "index", noteId: "n1" };
const ABSENT = /has no records yet|not in the project history/;

describe("a history that cannot be read as a whole", () => {
  it("is explained in one plain sentence, and a reason that is not known is not guessed", () => {
    expect(historyAwayText(LINKED)).toBe("The History of this project cannot be read here: project-history is a link or not a folder. Notes are not affected.");
    expect(historyAwayText(RESERVED)).toBe("The History of this project cannot be read here: the folder project-history holds a skill, not records. Notes are not affected.");
    expect(historyAwayText("the disk is away.")).toBe("The History of this project cannot be read here: the disk is away. Notes are not affected.");
  });

  it.each([LINKED, RESERVED])("is never called absent: %s", async (reason) => {
    const { store, page } = await open(away(reason));
    expect(store.get()).toMatchObject({ state: "ready", historyAway: reason, skipped: [] });
    expect(page(all)).toContain("No note names a file.");
    expect(page(ofNote)).toContain("The records behind this note cannot be read here.");
    expect(page({ kind: "record", name: ONE })).toContain("This record cannot be read here.");
    for (const ref of [all, ofNote, { kind: "record", name: ONE } as const]) expect(page(ref)).not.toMatch(ABSENT);
    // The reason stands above the page, and its raw words nowhere.
    expect(page(all)).not.toMatch(/Could not be read|fallback mode/);
  });

  it("leaves the files of the notes and the saving of notes as they are", async () => {
    const { at, store, page } = await open(away(LINKED, { map: { notes: notes(["paper.md"]), edges: [] } }));
    expect(page(all)).toContain("paper.md");
    expect(page(all)).not.toContain("No note names a file.");
    store.finish("n1", "Warm nights");
    await expect.poll(() => store.get().saving).toBe("saved");
    expect((at.view as Ready).map.notes[0]!.text).toBe("Warm nights");
    expect(store.get().historyAway).toBe(LINKED);
  });

  it("goes away with the cause, and comes back with it", async () => {
    const { at, store, page } = await open(away());
    at.view = view({ records: [record] });
    await store.load();
    expect(store.get()).toMatchObject({ historyAway: null, skipped: [] });
    expect(page(all)).toContain("Tide");
    at.view = away(RESERVED);
    await store.load();
    expect(store.get()).toMatchObject({ historyAway: RESERVED, records: [] });
    at.view = { state: "off" };
    await store.load();
    expect(store.get().historyAway).toBeNull();
  });
});

describe("a history that was read", () => {
  it("is called empty only when nothing was skipped", async () => {
    const { page } = await open(view());
    expect(page(all)).toContain("This folder has no records yet, and no note names a file.");
    expect(page({ kind: "record", name: ONE })).toContain("This record is not in the project history any more.");
  });

  it("names the records that could not be read, also behind a note, and claims no absence", async () => {
    const { page } = await open(view({ skipped: [ONE, "2030-04-09_other.md"] }));
    expect(page(all)).toContain(`Could not be read: ${ONE}, 2030-04-09_other.md.`);
    expect(page(ofNote)).toContain(`Could not be read: ${ONE}.`);
    expect(page({ kind: "record", name: ONE })).toContain("This record could not be read.");
    for (const ref of [all, ofNote, { kind: "record", name: ONE } as const]) expect(page(ref)).not.toMatch(ABSENT);
    expect(page({ kind: "record", name: TWO })).toContain("not in the project history any more");
  });

  it("shows the readable records beside the names of the others", async () => {
    const { page } = await open(view({ records: [record], skipped: [TWO] }));
    expect(page(all)).toContain("Tide");
    expect(page(all)).toContain(`Could not be read: ${TWO}.`);
  });
});
