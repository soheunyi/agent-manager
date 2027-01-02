// The research project behind one workstream, as this page holds it. It outlives the page component, so another tab,
// another map or a narrow window never loses a note, the place on the map or the page being read.

import { useEffect, useSyncExternalStore } from "react";
import type { AtlasLink, AtlasLinkRequest, AtlasLinks, AtlasMap, AtlasMapSaved, AtlasMapSaveRequest, AtlasNote, AtlasRecord, AtlasSourceRequest, AtlasView } from "../../../shared/projectAtlas.ts";
import { linkAtlasNote, loadAtlas, saveAtlasMap } from "../api.ts";
import { connected, movedNote, sameMap, withoutNote } from "./notes.ts";

export type MapMode = "research" | "agents";
/** What can be read over the map. */
export type Ref = { kind: "record"; name: string } | { kind: "source"; path: string; from?: AtlasSourceRequest["from"] } | { kind: "index"; noteId: string | null };
export interface Viewport {
  x: number;
  y: number;
  zoom: number;
}

export interface Research {
  /** `off` has no project. `absent` is a server that does not know of projects yet. */
  state: "loading" | "off" | "absent" | "unavailable" | "ready";
  reason: string | null;
  root: string | null;
  project: string | null;
  /** With the edits that are not saved yet. */
  map: AtlasMap;
  records: AtlasRecord[];
  skipped: string[];
  /** Why no record can be read, in the words of the server. Null when the history was read or there is none. */
  historyAway: string | null;
  links: AtlasLink[];
  /**
   * `changed` means that another window saved this map, and `moved` that it chose another project. Nothing more is
   * written then, and the notes stay on the page until the user has chosen.
   */
  saving: "saved" | "saving" | "failed" | "changed" | "moved";
  mode: MapMode;
  selected: string | null;
  /** Notes chosen together with `selected`. */
  more: readonly string[];
  /** The chosen line. A note and a line are never chosen together. */
  line: AtlasMap["edges"][number] | null;
  editing: string | null;
  /** A new note without words. It becomes part of the map with its first text. */
  fresh: AtlasNote | null;
  /** The pages open over the map, the last one on top. */
  reading: Ref[];
  canUndo: boolean;
}

export interface ResearchApi {
  load: (ws: string) => Promise<AtlasView>;
  save: (ws: string, body: AtlasMapSaveRequest) => Promise<AtlasMapSaved>;
  link: (ws: string, body: AtlasLinkRequest) => Promise<AtlasLinks>;
}

const EMPTY: AtlasMap = { notes: [], edges: [] };
const UNDO_LIMIT = 50;
const REFRESH_MS = 60_000;
const statusOf = (err: unknown): number | undefined => (err as { status?: number } | null)?.status;

/** What this browser keeps about a workstream between visits. */
interface Kept {
  /** It had a project last time, so its map does not flash past the Agents map while it loads. */
  known: boolean;
  mode: MapMode;
  view: Viewport | null;
}
const keyOf = (ws: string) => `am-research:${ws}`;
function readKept(ws: string): Kept {
  const none: Kept = { known: false, mode: "research", view: null };
  try {
    const raw = JSON.parse(localStorage.getItem(keyOf(ws)) ?? "null") as Partial<Kept> | null;
    if (!raw || typeof raw !== "object") return none;
    const v = raw.view;
    const good = v && [v.x, v.y, v.zoom].every((n) => typeof n === "number" && Number.isFinite(n)) && v.zoom > 0;
    return { known: raw.known === true, mode: raw.mode === "agents" ? "agents" : "research", view: good ? { x: v.x, y: v.y, zoom: v.zoom } : null };
  } catch {
    return none;
  }
}

export class ResearchStore {
  readonly ws: string;
  readonly kept: Kept;
  private readonly api: ResearchApi;
  private value: Research;
  private listeners = new Set<() => void>();
  private linking: Promise<void> = Promise.resolve();
  /** Null when the page holds no map of the server, so that any answer is taken over. */
  private revision: string | null = null;
  /** The map as the file has it. */
  private saved: AtlasMap = EMPTY;
  /** Keep the attempted write until its receipt or a fresh read establishes what reached disk. */
  private submitted: AtlasMapSaveRequest | null = null;
  private past: AtlasMap[] = [];
  /** Goes up when the page takes over what the server has, so that a save from before leaves it alone. */
  private turn = 0;
  /** Goes up with everything that makes an earlier look at the server old, so that its slower answer is not taken for news. */
  private look = 0;
  private busy: Promise<void> | null = null;

  constructor(ws: string, api: ResearchApi) {
    this.ws = ws;
    this.api = api;
    this.kept = readKept(ws);
    this.value = {
      state: "loading", reason: null, root: null, project: null, map: EMPTY, records: [], skipped: [], historyAway: null, links: [], saving: "saved",
      mode: this.kept.mode, selected: null, more: [], line: null, editing: null, fresh: null, reading: [], canUndo: false,
    };
  }

  get = (): Research => this.value;
  subscribe = (run: () => void): (() => void) => {
    this.listeners.add(run);
    return () => this.listeners.delete(run);
  };
  set(change: Partial<Research>): void {
    // Choosing one note lets the others go.
    this.value = { ...this.value, ...("selected" in change ? { more: [] } : {}), ...(change.selected ? { line: null } : {}), ...change };
    // Written, given up or deleted with its note: whatever ended the writing also decided about its words.
    if (this.value.editing !== this.draft?.id) this.draft = null;
    for (const run of this.listeners) run();
  }

  private keep(change: Partial<Kept>): void {
    Object.assign(this.kept, change);
    try {
      localStorage.setItem(keyOf(this.ws), JSON.stringify(this.kept));
    } catch {
      // Then it lasts as long as the page.
    }
  }
  setMode(mode: MapMode): void {
    this.keep({ mode });
    this.set({ mode });
  }
  keepView(view: Viewport): void {
    this.keep({ view });
  }

  get unsaved(): boolean {
    // Undo may have restored the exact saved object while a deletion is reaching disk.
    return this.submitted !== null || this.value.map !== this.saved;
  }
  /** The words in the open note as they are typed. They stay here when its field goes away with the page around it. */
  private draft: { id: string; text: string } | null = null;
  typed(id: string, text: string): void {
    if (this.value.editing === id) this.draft = { id, text };
  }
  wordsOf(note: AtlasNote): string {
    return this.draft?.id === note.id ? this.draft.text : note.text;
  }
  /** Closing the page now would lose something that the user wrote. */
  get atRisk(): boolean {
    const { map, fresh, editing } = this.value;
    const open = fresh?.id === editing ? fresh : map.notes.find((n) => n.id === editing);
    return this.unsaved || (open ? this.wordsOf(open) !== open.text : this.draft !== null);
  }
  /** The user has to choose first, so nothing is written. */
  private get held(): boolean {
    return this.value.saving === "changed" || this.value.saving === "moved";
  }

  async load(): Promise<void> {
    const look = this.look;
    try {
      const view = await this.api.load(this.ws);
      if (look !== this.look) return;
      if (!this.busy) this.take(view);
      // A reconnect can finish before the old save learns that its receipt is stale.
      // If that happens, re-read after the save settles, never reuse this snapshot.
      else if (this.submitted) void this.busy.then(() => {
        if (look === this.look && this.submitted) void this.load();
      });
    } catch (err) {
      if (look !== this.look) return;
      if (statusOf(err) === 404) {
        // Without the map there would be no way to see or copy what is not saved.
        if (!this.atRisk) this.set({ state: "absent" });
      }
      // What is already on the page stays. Before that, the Agents map is there until a later look succeeds.
      else if (this.value.state === "loading" && this.kept.known) this.set({ state: "unavailable", reason: err instanceof Error ? err.message : String(err) });
    }
  }

  /**
   * Takes over what the server has. Unsaved edits stay, and a file that changed under them is the user's to settle.
   * False means that the page kept its own.
   */
  take(view: AtlasView): boolean {
    const { root, map, editing, fresh: writing } = this.value;
    const other = root !== null && (view.state === "off" || view.root !== root);
    if (other && (this.unsaved || editing !== null || writing !== null)) {
      this.set({ saving: "moved" });
      return false;
    }
    // The words being typed come first. Saving them then says that the project is away.
    if (view.state === "unavailable" && (editing !== null || writing !== null)) return false;
    this.turn++;
    this.look++;
    if (view.state !== "ready") {
      this.keep({ known: view.state === "unavailable" });
      if (view.state === "off" || other) {
        this.saved = EMPTY;
        // The same project can come back with the same revision, and its notes are not on the page any more.
        this.revision = null;
        this.past = [];
        this.keep({ view: null });
        this.set({ project: null, map: EMPTY, records: [], skipped: [], historyAway: null, links: [], saving: "saved", selected: null, line: null, editing: null, fresh: null, reading: [], canUndo: false });
      }
      this.set(view.state === "off" ? { state: "off", reason: null, root: null } : { state: "unavailable", reason: view.reason, root: view.root });
      return true;
    }
    // Another map starts at its own notes.
    this.keep({ known: true, ...(other ? { view: null } : {}) });
    const historyAway = view.historyUnavailableReason ?? null;
    // The server lists the same reason as a file that could not be read.
    const skipped = view.skipped.filter((name) => name !== historyAway);
    const base = { state: "ready" as const, reason: null, root: view.root, project: view.project, records: view.records, skipped, historyAway, links: view.links };
    const sent = this.submitted;
    if (!other && sent && sent.root === view.root && sent.revision === this.revision &&
        (view.revision === sent.revision || sameMap(view.map, sent.map))) {
      // Either the old revision is intact or this is our own write. Keep newer edits
      // (including Undo), the text being typed and the undo stack on the page.
      if (view.revision !== sent.revision) this.saved = sent.map;
      if (sameMap(map, view.map)) this.saved = map;
      this.revision = view.revision;
      this.submitted = null;
      this.set({ ...base, saving: this.unsaved ? "failed" : "saved" });
      return true;
    }
    if (!other && view.revision === this.revision) {
      // What the user had to choose about is gone: the file and the project are the ones the edits were made on.
      this.set({ ...base, ...(this.held ? { saving: this.unsaved ? "failed" : "saved" } : {}) });
      return true;
    }
    // Words being typed are not in the map yet. Finishing them on another text of the note would write over that text.
    const textIn = (at: AtlasMap) => at.notes.find((n) => n.id === editing)?.text;
    const clash = editing !== null && textIn(map) !== undefined && textIn(view.map) !== textIn(map);
    if (!other && (this.unsaved || clash)) {
      this.set({ ...base, saving: "changed" });
      return false;
    }
    this.revision = view.revision;
    this.saved = view.map;
    this.past = [];
    const has = (id: string | null) => (id !== null && view.map.notes.some((n) => n.id === id) ? id : null);
    const fresh = other ? null : this.value.fresh;
    this.set({
      ...base, map: view.map, saving: "saved", canUndo: false, fresh,
      ...(fresh ? { selected: fresh.id } : this.chosenIn(view.map)), editing: fresh?.id ?? has(this.value.editing), ...(other ? { reading: [] } : {}),
    });
    return true;
  }

  /** A change to the map, saved right away. */
  draw(map: AtlasMap, more: Partial<Research> = {}): void {
    if (map === this.value.map) return this.set(more);
    this.past = [...this.past, this.value.map].slice(-UNDO_LIMIT);
    this.set({ ...more, map, canUndo: true });
    if (!this.submitted) void this.save();
  }
  undo(): void {
    const map = this.past.pop();
    if (!map) return;
    this.set({ map, canUndo: this.past.length > 0, ...this.chosenIn(map), line: null, editing: null, fresh: null });
    this.settle();
    if (!this.submitted) void this.save();
  }
  /** With nothing of the user's left to lose, there is nothing to choose either. */
  private settle(): void {
    if (!this.held || this.unsaved || this.value.editing !== null || this.value.fresh !== null) return;
    this.set({ saving: "saved" });
    void this.load();
  }

  /** One save at a time, the newest state each time. */
  save(): Promise<void> {
    if (this.held) return Promise.resolve();
    if (this.busy) return this.busy;
    const before = this.saved.notes;
    return (this.busy = this.write().finally(() => {
      this.busy = null;
      // A note that comes back has its links again, and only the server knows them.
      if (this.saved.notes.some((n) => !before.some((b) => b.id === n.id))) void this.load();
    }));
  }
  private async write(): Promise<void> {
    if (this.submitted) {
      // Try again can precede the reconnect refresh. Check the earlier write before
      // sending a newer one, and never send changes made during this check.
      const { turn } = this;
      const retry = this.value.map;
      this.look++;
      const view = await this.api.load(this.ws).catch(() => null);
      if (!view || turn !== this.turn || !this.take(view) || this.submitted || this.value.map !== retry) return;
    }
    while (this.unsaved) {
      const { map, root } = this.value;
      if (root === null) return;
      this.look++;
      const { turn } = this;
      const submitted = { root, revision: this.revision ?? "", map };
      this.submitted = submitted;
      this.set({ saving: "saving" });
      try {
        const { revision } = await this.api.save(this.ws, submitted);
        if (turn !== this.turn) return;
        this.submitted = null;
        this.revision = revision;
        this.saved = map;
      } catch (err) {
        if (turn !== this.turn) return;
        if (!(err as { saveUncertain?: boolean } | null)?.saveUncertain) this.submitted = null;
        if (statusOf(err) !== 409) return this.set({ saving: this.unsaved ? "failed" : "saved" });
        // An answer that got lost looks the same as a change by someone else, but then the file holds this very map.
        const view = await this.api.load(this.ws).catch(() => null);
        if (turn !== this.turn) return;
        if (view?.state !== "ready" || view.root !== root || !sameMap(view.map, map)) {
          this.set({ saving: "failed" });
          if (view) this.take(view);
          return;
        }
        this.revision = view.revision;
        this.saved = map;
      }
      this.look++;
    }
    this.set({ saving: "saved" });
  }

  /** Drops the unsaved edits for the map that another window saved. */
  async takeNewer(): Promise<void> {
    const { map, editing, fresh } = this.value;
    const { draft } = this;
    const view = await this.api.load(this.ws);
    // A second click, or a choice that is settled by now.
    if (!this.held) return;
    if (view.state === "unavailable") throw new Error(`Nothing was dropped. The other version cannot be read: ${view.reason}`);
    if (this.value.map !== map || this.value.editing !== editing || this.value.fresh !== fresh || this.draft !== draft) {
      throw new Error("Nothing was dropped. You changed the map while the other version was loading");
    }
    this.submitted = null;
    this.saved = map;
    this.revision = null;
    this.set({ saving: "saved", editing: null, fresh: null });
    this.take(view);
  }

  /** The notes that are chosen, the first one first. */
  get chosen(): string[] {
    const { selected, more } = this.value;
    return selected === null ? [] : [selected, ...more];
  }
  private chosenIn(map: AtlasMap): Pick<Research, "selected" | "more"> {
    const [selected = null, ...more] = this.chosen.filter((id) => map.notes.some((n) => n.id === id));
    return { selected, more };
  }
  /** Adds a note to those that are chosen, or lets it go. */
  choose(id: string): void {
    const { chosen } = this;
    const [selected = null, ...more] = chosen.includes(id) ? chosen.filter((c) => c !== id) : [...chosen, id];
    this.set({ selected, more, line: null });
  }
  /** Moves several notes in one step. */
  place(places: ReadonlyMap<string, { x: number; y: number }>): void {
    const { map } = this.value;
    if (places.size > 0) this.draw({ ...map, notes: map.notes.map((n) => ({ ...n, ...places.get(n.id) })) });
  }

  addNote(note: AtlasNote): void {
    this.set({ fresh: note, selected: note.id, editing: note.id });
  }
  /** Ends the writing in a note. An empty new note leaves nothing behind, and an emptied one keeps its text. */
  finish(id: string, text: string): void {
    const { fresh, map, editing, selected } = this.value;
    const done = { editing: editing === id ? null : editing };
    const next = text.trim();
    if (fresh?.id === id) {
      if (next) this.draw({ ...map, notes: [...map.notes, { ...fresh, text: next }] }, { ...done, fresh: null });
      else {
        this.set({ ...done, fresh: null, selected: selected === id ? null : selected });
        this.settle();
      }
      return;
    }
    const note = map.notes.find((n) => n.id === id);
    if (!note || !next || next === note.text.trim()) {
      this.set(done);
      return this.settle();
    }
    this.draw({ ...map, notes: map.notes.map((n) => (n.id === id ? { ...n, text: next } : n)) }, done);
  }
  /** Ends the writing in whatever note is open, as leaving its field does. */
  finishOpen(): void {
    const { fresh, map, editing } = this.value;
    for (const note of [fresh, map.notes.find((n) => n.id === editing)]) if (note) this.finish(note.id, this.wordsOf(note));
  }
  /** Moves a note and chooses it, unless it is one of several being chosen. */
  move(id: string, x: number, y: number, choose = true): void {
    const { fresh, map } = this.value;
    if (fresh?.id === id) this.set({ fresh: { ...fresh, x: Math.round(x), y: Math.round(y) } });
    else this.draw(movedNote(map, id, x, y), choose ? { selected: id } : {});
  }
  connect(from: string, to: string): void {
    const { map } = this.value;
    const has = (id: string) => map.notes.some((n) => n.id === id);
    if (from !== to && has(from) && has(to) && !connected(map, from, to)) this.draw({ ...map, edges: [...map.edges, { from, to }] });
  }
  disconnect(from: string, to: string): void {
    const { map } = this.value;
    this.draw({ ...map, edges: map.edges.filter((e) => e.from !== from || e.to !== to) }, { line: null });
  }
  remove(id: string): void {
    this.draw(withoutNote(this.value.map, id), { selected: null, editing: null });
  }

  /** Ties a note to a place, or unties it. The chat there hears nothing of it. */
  link(noteId: string, place: string, on: boolean): Promise<void> {
    const { root } = this.value;
    // One at a time, because every answer holds all the links.
    const linked = this.linking.then(() => this.putLink(root, noteId, place, on));
    this.linking = linked.catch(() => {});
    return linked;
  }
  private async putLink(root: string | null, noteId: string, place: string, on: boolean): Promise<void> {
    // The server knows a note only once the map with it is saved.
    await this.save();
    if (root === null || this.value.root !== root) return;
    if (this.unsaved || this.held) throw new Error("Not linked: the last change to this map is not saved yet");
    try {
      const { links } = await this.api.link(this.ws, { root, noteId, place, on });
      // The page can show another project by now.
      if (this.value.root !== root) return;
      this.look++;
      this.set({ links });
    } catch (err) {
      if (statusOf(err) === 409) await this.load();
      throw err;
    }
  }

  read(ref: Ref): void {
    this.set({ reading: [...this.value.reading, ref] });
  }
  back(): void {
    this.set({ reading: this.value.reading.slice(0, -1) });
  }
  showNote(id: string): void {
    this.setMode("research");
    this.set({ selected: id, reading: [] });
  }
}

const stores = new Map<string, ResearchStore>();
// The browser asks before it closes a page with a note that is not in the file, also one of a workstream out of sight.
if (typeof window !== "undefined") {
  window.addEventListener("beforeunload", (e) => {
    if (unsavedIn().length > 0) e.preventDefault();
  });
}
const live: ResearchApi = { load: loadAtlas, save: saveAtlasMap, link: linkAtlasNote };

/** Where closing the page now would lose something, also out of sight. */
export const unsavedIn = (): string[] => [...stores.values()].filter((s) => s.atRisk).map((s) => s.ws);
const watchers = new Set<() => void>();
const watch = (run: () => void) => {
  watchers.add(run);
  return () => void watchers.delete(run);
};
const unsavedNow = () => JSON.stringify(unsavedIn());
/** The same, kept up to date on the page. */
export const useUnsaved = (): string[] => JSON.parse(useSyncExternalStore(watch, unsavedNow, unsavedNow)) as string[];

/** `known`: the page has it from the server that there is a project, so a map that cannot be read says so. */
export function useResearch(ws: string, known = false): { store: ResearchStore; research: Research } {
  let store = stores.get(ws);
  if (!store) {
    stores.set(ws, (store = new ResearchStore(ws, live)));
    if (known) store.kept.known = true;
    store.subscribe(() => watchers.forEach((run) => run()));
  }
  const at = store;
  const research = useSyncExternalStore(at.subscribe, at.get, at.get);
  useEffect(() => {
    const refresh = () => {
      if (document.visibilityState === "visible" && at.get().state !== "absent") void at.load();
    };
    void at.load();
    const timer = setInterval(refresh, REFRESH_MS);
    window.addEventListener("focus", refresh);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", refresh);
    };
  }, [at]);
  return { store: at, research };
}
