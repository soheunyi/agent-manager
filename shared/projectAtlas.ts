// What the page and the server exchange about a workstream's research project: the free Research Map, the
// Project History records and the files behind them. The files stay where they are. The Research Manager app
// and the project folder own them, and the Agent Manager keeps only the chosen folder and which note belongs
// with which place.
//
// All routes are under /api/atlas/:workstreamId.
//
// `root` in a request is the `root` of the AtlasView that the page shows. Another window can choose another
// folder in between. Then the answer is 409 and nothing happens, so no note or link reaches the wrong project.
//   GET    /             AtlasView
//   GET    /choices      AtlasChoices
//   PUT    /project      AtlasProjectRequest -> AtlasView
//   DELETE /project      AtlasView, always "off". No file and no link is deleted.
//   PUT    /map          AtlasMapSaveRequest -> AtlasMapSaved. 409: the map changed elsewhere. 503: another app holds it.
//   PUT    /links        AtlasLinkRequest -> AtlasLinks. Sends nothing to any chat.
//   GET    /source       ?root=&path=&from=record -> AtlasSource
//   POST   /source/open  AtlasSourceRequest -> as /api/open-file

/** A note as it is in map.md. Fields that this version does not know are passed through and survive a save. */
export interface AtlasNote {
  id: string;
  text: string;
  x: number;
  y: number;
  /** Absent means automatic. Leaving it out of a save makes it automatic again. */
  width?: number;
  height?: number;
  color: string;
  group: string | null;
  /** Paths from the project folder. */
  files: string[];
  /** File names of Project History records. */
  history: string[];
}

export interface AtlasEdge {
  from: string;
  to: string;
}

export interface AtlasMap {
  notes: AtlasNote[];
  edges: AtlasEdge[];
}

export interface AtlasRecord {
  /** The file name, for example 2026-12-28_keep-main-beside-the-map.md */
  name: string;
  title: string;
  date: string;
  significance: "major" | "standard" | "minor" | "";
  superseded: boolean;
  related: string[];
  body: string;
}

/** Which note belongs with which place: an Idea ID, or the workstream ID for Main. Never a chat, so it outlives one. */
export interface AtlasLink {
  noteId: string;
  place: string;
}

/** The revision of a map that has no file yet. The first save creates the file. */
export const NEW_MAP = "new";

export type AtlasView =
  /** The user has chosen no project for this workstream. */
  | { state: "off" }
  /** The folder is gone, or the map cannot be read. Nothing was changed. */
  | { state: "unavailable"; root: string; reason: string }
  | {
      state: "ready";
      root: string;
      /** The name of the project folder. */
      project: string;
      revision: string;
      map: AtlasMap;
      /** Newest first. */
      records: AtlasRecord[];
      /** Records that could not be read. */
      skipped: string[];
      links: AtlasLink[];
      /** Why the whole history cannot be read while the notes can. Only the server of a laptop without its Hub says so. */
      historyUnavailableReason?: string;
    };

/** Folders that the chats of the workstream use. Only the user picks one. */
export interface AtlasChoices {
  choices: { root: string; map: boolean; history: boolean }[];
}

export interface AtlasProjectRequest {
  root: string;
}

export interface AtlasMapSaveRequest {
  root: string;
  revision: string;
  map: AtlasMap;
}

export interface AtlasMapSaved {
  revision: string;
}

export interface AtlasLinkRequest {
  root: string;
  noteId: string;
  place: string;
  on: boolean;
}

export interface AtlasLinks {
  links: AtlasLink[];
}

export interface AtlasSourceRequest {
  root: string;
  path: string;
  /** "record": the path was written in a record, so it starts at the history folder. Otherwise at the project folder. */
  from?: "record";
}

export interface AtlasSource {
  /** From the project folder. */
  path: string;
  title: string;
  modifiedAt: number;
  /** "other" can only be opened in its own app. */
  kind: "text" | "image" | "other";
  text?: string;
  dataUrl?: string;
  /** Only the beginning of the text is here. */
  truncated?: boolean;
}
