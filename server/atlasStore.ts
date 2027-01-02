// Which project folder the user chose for a workstream, and which notes of its map belong with which place.
// Two additive tables of registry.db, created on the first choice. They hold no note text and no file content.

import type { DatabaseSync } from "node:sqlite";
import type { AtlasLink } from "../shared/projectAtlas.ts";
import { RegistryError } from "./registryError.ts";

const hasTables = (db: DatabaseSync): boolean =>
  db.prepare("select 1 from sqlite_master where type = 'table' and name = 'atlas_note_links'").get() !== undefined;

/** Called inside Registry.deleteWorkstream's transaction. */
export function deleteWorkstreamAtlas(db: DatabaseSync, workstreamId: string): void {
  if (!hasTables(db)) return;
  db.prepare("delete from atlas_note_links where workstream_id = ?").run(workstreamId);
  db.prepare("delete from atlas_projects where workstream_id = ?").run(workstreamId);
}

/** Called inside Registry.deleteIdea's transaction. */
export function deleteIdeaAtlasLinks(db: DatabaseSync, ideaId: string): void {
  if (hasTables(db)) db.prepare("delete from atlas_note_links where place = ?").run(ideaId);
}

export type BindingEvent = "close" | { kind: "choose" | "forget" | "delete"; projectId: string };

export class AtlasStore {
  private readonly db: DatabaseSync;
  private readonly listeners = new Set<(event: BindingEvent) => void>();

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  /** Local observers reread the committed selection. No paths or snapshots in events. */
  observeBindings(listener: (event: BindingEvent) => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  notifyBindings(event: BindingEvent) {
    for (const listener of this.listeners) {
      try { listener(event); } catch { /* An observer cannot undo a committed choice. */ }
    }
    if (event === "close") this.listeners.clear();
  }

  private needWorkstream(id: string): void {
    if (!this.db.prepare("select 1 from workstreams where id = ?").get(id)) throw new RegistryError(404, "unknown workstream");
  }

  private createTables(): void {
    this.db.exec(`
      create table if not exists atlas_projects (
        workstream_id text primary key,
        root          text not null,
        chosen_at     integer not null
      );
      create table if not exists atlas_note_links (
        workstream_id text not null,
        root          text not null,
        note_id       text not null,
        place         text not null,
        created_at    integer not null,
        primary key (workstream_id, root, note_id, place)
      );
    `);
  }

  project(workstreamId: string): string | null {
    this.needWorkstream(workstreamId);
    if (!hasTables(this.db)) return null;
    const row = this.db.prepare("select root from atlas_projects where workstream_id = ?").get(workstreamId);
    return (row?.root as string | undefined) ?? null;
  }

  choose(workstreamId: string, root: string, now = Date.now()): void {
    this.needWorkstream(workstreamId);
    this.createTables();
    this.db
      .prepare(
        `insert into atlas_projects (workstream_id, root, chosen_at) values (?, ?, ?)
         on conflict (workstream_id) do update set root = excluded.root, chosen_at = excluded.chosen_at`,
      )
      .run(workstreamId, root, now);
    this.notifyBindings({ kind: "choose", projectId: workstreamId });
  }

  /** Its links stay, so choosing the same folder again brings them back. */
  forget(workstreamId: string): void {
    this.needWorkstream(workstreamId);
    if (hasTables(this.db)) this.db.prepare("delete from atlas_projects where workstream_id = ?").run(workstreamId);
    this.notifyBindings({ kind: "forget", projectId: workstreamId });
  }

  /**
   * The links of the notes in `noteIds`. A link whose note is gone is left out but kept, because an undo here or
   * in the Research Manager app can bring the note back.
   */
  links(workstreamId: string, root: string, noteIds: ReadonlySet<string>): AtlasLink[] {
    if (!hasTables(this.db)) return [];
    const rows = this.db
      .prepare(
        `select note_id, place from atlas_note_links
         where workstream_id = ?1 and root = ?2
           and (place = ?1 or place in (select id from ideas where workstream_id = ?1))
         order by created_at, rowid`,
      )
      .all(workstreamId, root) as { note_id: string; place: string }[];
    return rows.filter((r) => noteIds.has(r.note_id)).map((r) => ({ noteId: r.note_id, place: r.place }));
  }

  setLink(workstreamId: string, root: string, noteId: string, place: string, on: boolean, now = Date.now()): void {
    this.needWorkstream(workstreamId);
    if (!on) {
      this.db
        .prepare("delete from atlas_note_links where workstream_id = ? and root = ? and note_id = ? and place = ?")
        .run(workstreamId, root, noteId, place);
      return;
    }
    if (place !== workstreamId && !this.db.prepare("select 1 from ideas where id = ? and workstream_id = ?").get(place, workstreamId)) {
      throw new RegistryError(404, "that Idea is not in this workstream");
    }
    this.db
      .prepare("insert or ignore into atlas_note_links (workstream_id, root, note_id, place, created_at) values (?, ?, ?, ?, ?)")
      .run(workstreamId, root, noteId, place, now);
  }
}
