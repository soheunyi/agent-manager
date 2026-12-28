import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AtlasMap, AtlasNote, AtlasView } from "../shared/projectAtlas.ts";
import { handleAtlasRoute } from "../server/atlasRoutes.ts";
import { buildMainHandoff } from "../server/mainHandoff.ts";
import { projectHubIdentity } from "../server/offlineHubIdentity.ts";
import { Registry } from "../server/registry.ts";
import { verifyRegistryCore } from "../server/registryBackup.ts";
import { decodeMap, encodeMap, historyFolder, loadMap, loadRecords, mapPath, readRecord, saveMap } from "../server/researchMap.ts";

// Invented projects in temporary folders only.
const APP = path.join(os.homedir(), ".agents/skills/project-context/app/research_manager.py");
const onMac = process.platform === "darwin";
const note = (id: string, text = id, more: Partial<AtlasNote> = {}): AtlasNote => ({ id, text, x: 0, y: 0, color: "", group: null, files: [], history: [], ...more });

let dir = "";
let home = "";
let root = "";
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "am-atlas-")));
  home = path.join(dir, "home");
  root = path.join(home, "drains");
  fs.mkdirSync(path.join(root, "project-history"), { recursive: true });
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("map format", () => {
  const FILE =
    '# Research map\n\n<!-- rm:{"edges":[{"from":"a","to":"b","kind":"later"}],"view":{"x":4,"y":5,"zoom":0.5},"future":1} -->\n' +
    '\n<!-- rm:{"id":"a","x":1,"y":2,"color":"","group":null,"files":["x\\u002d\\u002dy.csv"],"history":[],"pinned":true} -->\n비가 오면\n둘째 줄\n' +
    '\n<!-- rm:{"id":"b","x":3,"y":4,"width":220,"color":"sky","group":"g","files":[],"history":[]} -->\na <!--- rm: b\n\n';

  it("reads the app's file and writes the same bytes back", () => {
    const map = decodeMap(Buffer.from(FILE));
    expect(map.notes.map((n) => n.text)).toEqual(["비가 오면\n둘째 줄", "a <!-- rm: b\n"]);
    expect(map.notes[0]!.files).toEqual(["x--y.csv"]);
    expect(encodeMap(map).toString()).toBe(FILE);
  });

  it.each([
    ["another file", "# Notes\n"],
    ["a cut file", FILE.slice(0, 60)],
    ["text before the first note", FILE.replace("\n\n<!-- rm:{\"id\":\"a\"", "\nlost\n<!-- rm:{\"id\":\"a\"")],
    ["a line to a missing note", FILE.replace('"to":"b"', '"to":"c"')],
    ["two notes with one ID", FILE.replace('"id":"b"', '"id":"a"')],
  ])("refuses %s", (_, text) => expect(() => decodeMap(Buffer.from(text))).toThrow());

  it.runIf(onMac)("keeps what the page does not know, and lets a note return to automatic size", async () => {
    const file = mapPath(root, home);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, FILE);
    const { revision, map } = await loadMap(file);
    const next: AtlasMap = { notes: [note("a", "바꿈", { x: 9 }), note("b"), note("c")], edges: [{ from: "a", to: "b" }] };
    const saved = await saveMap(file, revision, next);
    const now = decodeMap(fs.readFileSync(file));
    expect(now).toMatchObject({ future: 1, view: { x: 4, y: 5, zoom: 0.5 }, edges: [{ from: "a", to: "b", kind: "later" }] });
    expect(now.notes[0]).toMatchObject({ text: "바꿈", x: 9, pinned: true });
    expect(now.notes[1]).not.toHaveProperty("width");
    expect(await saveMap(file, saved.revision, next)).toEqual(saved);
    await expect(saveMap(file, revision, map)).rejects.toMatchObject({ status: 409 });
    await expect(saveMap(file, saved.revision, { notes: [note("a", "\ud800")], edges: [] })).rejects.toMatchObject({ status: 400 });
    expect((await loadMap(file)).revision).toBe(saved.revision);
    expect(fs.readdirSync(path.dirname(file)).sort()).toEqual(["map.md", "map.md.lock"]);
  });

  it.runIf(onMac)("lets only one of two saves at the same time win", async () => {
    const file = mapPath(root, home);
    const saves = await Promise.allSettled(["one", "two", "three"].map((t) => saveMap(file, "new", { notes: [note("a", t)], edges: [] })));
    expect(saves.filter((s) => s.status === "fulfilled")).toHaveLength(1);
    expect((await loadMap(file)).map.notes).toHaveLength(1);
  });
});

describe.runIf(onMac && fs.existsSync(APP))("together with the installed Research Manager app", () => {
  const python = (code: string) => {
    const head = `import sys, json, pathlib\nsys.path.insert(0, ${JSON.stringify(path.dirname(APP))})\nimport research_manager as rm\nw = rm.Workspace(${JSON.stringify(root)})\n`;
    return { args: ["-B", "-c", head + code], opts: { env: { ...process.env, HOME: home } } };
  };
  const run = (code: string): string => {
    const { args, opts } = python(code);
    return execFileSync("python3", args, opts).toString().trim();
  };

  it("shares one file, one format and one revision", async () => {
    const file = mapPath(root, home);
    expect(run("print(w.canvas)")).toBe(file);
    const text = 'a -- b\n<!-- rm:{} -->\n<!--- 셋\n\n';
    const first = await saveMap(file, "new", { notes: [note("n1", text, { files: ["a--b.csv"], width: 200.5 }), note("n2", "")], edges: [{ from: "n1", to: "n2" }] });
    const seen = JSON.parse(run("print(json.dumps(w.load()))"));
    expect(seen.revision).toBe(first.revision);
    expect(seen.state.notes[0]).toMatchObject({ text, files: ["a--b.csv"], width: 200.5 });

    // The app encodes the same state to the same bytes.
    expect(run("print(rm.revision(rm.encode(w.load()['state'])))")).toBe(first.revision);
    const second = run("d = w.load(); d['state']['notes'][1]['text'] = '앱에서 씀'; print(w.save(d['revision'], d['state'])['revision'])");
    const loaded = await loadMap(file);
    expect(loaded.revision).toBe(second);
    expect(loaded.map.notes.map((n) => n.text)).toEqual([text, "앱에서 씀"]);

    // Each side refuses to write over what the other saved.
    await expect(saveMap(file, first.revision, loaded.map)).rejects.toMatchObject({ status: 409 });
    await saveMap(file, second, { ...loaded.map, edges: [] });
    expect(run(`try:\n  w.save(${JSON.stringify(second)}, w.load()['state'])\nexcept rm.Conflict:\n  print('conflict')`)).toBe("conflict");
  });

  it("waits for the app's lock", async () => {
    const file = mapPath(root, home);
    const { revision, map } = await saveMap(file, "new", { notes: [note("a")], edges: [] }).then(() => loadMap(file));
    const { args, opts } = python("with rm.locked(w.canvas):\n  print('held', flush=True)\n  sys.stdin.read()");
    const app = spawn("python3", args, opts);
    try {
      await new Promise((resolve) => app.stdout.once("data", resolve));
      await expect(saveMap(file, revision, { ...map, notes: [] }, 120)).rejects.toMatchObject({ status: 503 });
      const waiting = saveMap(file, revision, { ...map, notes: [note("a", "나중")] });
      setTimeout(() => app.stdin.end(), 150);
      await waiting;
      expect((await loadMap(file)).map.notes[0]!.text).toBe("나중");
    } finally {
      app.kill();
    }
  });

  it("lists records in the same order, also with dates of different lengths", async () => {
    for (const [name, date] of [["2026-01-09_a.md", "2026-01"], ["2026-01-01_b.md", "2026-01-02"], ["2026-01-05_c.md", "2026-01-02"], ["2025-12-31_d.md", "2026"]]) {
      fs.writeFileSync(path.join(root, "project-history", name!), `---\ndate: ${date}\n---\n# x\n`);
    }
    const ours = (await loadRecords(root)).records.map((r) => r.name);
    expect(ours).toEqual(["2026-01-05_c.md", "2026-01-01_b.md", "2026-01-09_a.md", "2025-12-31_d.md"]);
    expect(JSON.parse(run("print(json.dumps([r['name'] for r in w.records()['records']]))"))).toEqual(ours);
  });

  it("reads records the same way", () => {
    const samples: Record<string, string> = {
      "2026-01-02_plain.md": "No heading\n",
      "2026-01-03_full_[superseded].md": "\uFEFF---\r\ndate: '2026-01-04'\r\nsignificance: major\r\nrelated:\r\n  - 2026-01-02_plain.md\r\n  - \"b.md\"\r\nother: x\r\n---\r\n\r\n# 강우량만 쓰지 않는다 \r\n\r\nWhy.\r\n",
      "2026-01-05_odd.md": "---\nsignificance: huge\nrelated: []\n---\n# Odd\n",
    };
    for (const [name, text] of Object.entries(samples)) {
      fs.writeFileSync(path.join(root, "project-history", name), text);
      const theirs = JSON.parse(run(`print(json.dumps(rm.read_record(w.history / ${JSON.stringify(name)})))`));
      const ours = readRecord(name, text);
      expect({ ...ours, title: ours.title.trim() }).toEqual({ ...theirs, title: theirs.title.trim() });
    }
  });
});

describe.runIf(onMac)("routes", () => {
  const cleanup: (() => void)[] = [];
  const opened: string[][] = [];
  let registry: Registry;
  let ws = "";
  let idea = "";
  let base = "";
  let folders: string[] = [];
  afterEach(() => {
    cleanup.splice(0).reverse().forEach((run) => run());
    opened.length = 0;
  });

  beforeEach(async () => {
    registry = new Registry(path.join(dir, "registry.db"));
    cleanup.push(() => registry.close());
    ws = registry.createWorkstream("Drains").id;
    idea = registry.addIdea(ws, "Cause", "", "user", false).id;
    folders = [root];
    const sendJson = (res: http.ServerResponse, status: number, body: unknown) =>
      void res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    const readJson = async (req: http.IncomingMessage): Promise<unknown> => {
      let text = "";
      for await (const chunk of req) text += String(chunk);
      return JSON.parse(text);
    };
    const server = http.createServer((req, res) => {
      const ctx = { store: registry.atlas, folders: () => folders, home, open: async (args: string[]) => opened.push(args), sendJson, readJson };
      void handleAtlasRoute(ctx, req, res, new URL(req.url!, "http://local"), req.method!).then((handled) => {
        if (!handled) sendJson(res, 418, {});
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanup.push(() => server.close());
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/atlas/`;
  });

  /** As the page does, a request names the folder that it shows. */
  const call = async (method: string, at: string, body?: unknown, id = ws, shown = root) => {
    if (/^\/(map|links|source)/.test(at)) {
      if (body) body = { root: shown, ...body };
      else at += `${at.includes("?") ? "&" : "?"}root=${encodeURIComponent(shown)}`;
    }
    const res = await fetch(base + id + at, { method, ...(body !== undefined && { body: JSON.stringify(body), headers: { "content-type": "application/json" } }) });
    return { status: res.status, body: (await res.json()) as any };
  };
  const choose = async (folder = root) => (await call("PUT", "/project", { root: folder })).body as Extract<AtlasView, { state: "ready" }>;
  const tables = () => registry.getDatabase().prepare("select name from sqlite_master where name like 'atlas_%' and type = 'table'").all().length;

  it("shows nothing until the user chooses a folder, and creates no file by looking", async () => {
    fs.writeFileSync(path.join(root, "project-history", "2026-01-02_first.md"), "# First\n");
    expect((await call("GET", "")).body).toEqual({ state: "off" });
    expect((await call("GET", "/source?path=a.md")).status).toBe(409);
    expect((await call("PUT", "/map", { revision: "new", map: { notes: [], edges: [] } })).status).toBe(409);
    expect(tables()).toBe(0);
    expect((await call("GET", "/choices")).body).toEqual({ choices: [{ root, map: false, history: true }] });
    expect(await choose()).toMatchObject({ state: "ready", project: "drains", revision: "new", map: { notes: [], edges: [] }, records: [{ title: "First" }], links: [] });
    expect(fs.existsSync(path.join(home, ".local"))).toBe(false);
    expect((await call("DELETE", "/project")).body).toEqual({ state: "off" });
    expect((await call("GET", "", undefined, "00000000-0000-0000-0000-000000000000")).status).toBe(404);
  });

  it("offers the main checkout for a worktree and leaves out folders that hold everything", async () => {
    const tree = path.join(dir, "tree");
    fs.mkdirSync(tree);
    fs.writeFileSync(path.join(tree, ".git"), `gitdir: ${root}/.git/worktrees/tree\n`);
    folders = [tree, home, "/", "relative", path.join(dir, "gone")];
    expect((await call("GET", "/choices")).body.choices.map((c: { root: string }) => c.root)).toEqual([root]);
    for (const bad of [home, "/", "relative", dir]) expect((await call("PUT", "/project", { root: bad })).status).toBe(400);
    expect((await call("PUT", "/project", { root: path.join(dir, "gone") })).status).toBe(404);
  });

  it("finds the main checkout of a worktree with a relative path", async () => {
    const tree = path.join(dir, "tree");
    fs.mkdirSync(tree);
    fs.writeFileSync(path.join(tree, ".git"), "gitdir: ../home/drains/.git/worktrees/tree\n");
    folders = [tree];
    expect((await call("GET", "/choices")).body.choices).toEqual([{ root, map: false, history: true }]);
  });

  it("links notes to places, hides the link of a deleted note and restores it with the note", async () => {
    await choose();
    const map = { notes: [note("n1"), note("n2")], edges: [] };
    const { revision } = (await call("PUT", "/map", { revision: "new", map })).body;
    await call("PUT", "/links", { noteId: "n1", place: idea, on: true });
    expect((await call("PUT", "/links", { noteId: "n2", place: ws, on: true })).body.links).toEqual([{ noteId: "n1", place: idea }, { noteId: "n2", place: ws }]);
    expect((await call("PUT", "/links", { noteId: "gone", place: idea, on: true })).status).toBe(404);
    expect((await call("PUT", "/links", { noteId: "n1", place: "other", on: true })).status).toBe(404);

    const without = (await call("PUT", "/map", { revision, map: { notes: [note("n2")], edges: [] } })).body.revision;
    expect((await call("GET", "")).body.links).toEqual([{ noteId: "n2", place: ws }]);
    await call("PUT", "/map", { revision: without, map });
    expect((await call("GET", "")).body.links).toHaveLength(2);

    // Another project has its own links. Coming back finds the old ones.
    const other = path.join(home, "other");
    fs.mkdirSync(other);
    expect((await choose(other)).links).toEqual([]);
    expect((await choose()).links).toHaveLength(2);
    expect((await call("PUT", "/links", { noteId: "n2", place: ws, on: false })).body.links).toEqual([{ noteId: "n1", place: idea }]);
    registry.deleteIdea(idea);
    expect((await call("GET", "")).body.links).toEqual([]);
    registry.deleteWorkstream(ws);
    expect(registry.getDatabase().prepare("select count(*) as n from atlas_projects").get()).toEqual({ n: 0 });
  });

  it("never puts notes or links in another project when the folder changes in between", async () => {
    const other = path.join(home, "other");
    fs.mkdirSync(other);
    const map = { notes: [note("n1")], edges: [] };
    // Neither project has a map yet, so both have the revision "new".
    await choose();
    expect((await choose(other)).revision).toBe("new");
    expect((await call("PUT", "/map", { revision: "new", map })).status).toBe(409);
    expect(fs.existsSync(path.join(home, ".local"))).toBe(false);

    // The two maps are the same, down to the revision and the note IDs.
    const one = (await call("PUT", "/map", { revision: "new", map }, ws, other)).body.revision;
    await choose();
    expect((await call("PUT", "/map", { revision: "new", map })).body.revision).toBe(one);
    expect((await call("PUT", "/links", { noteId: "n1", place: idea, on: true }, ws, other)).status).toBe(409);
    expect((await call("PUT", "/map", { revision: one, map: { notes: [], edges: [] } }, ws, other)).status).toBe(409);
    fs.writeFileSync(path.join(root, "a.md"), "here");
    expect((await call("GET", "/source?path=a.md", undefined, ws, other)).status).toBe(409);
    expect((await call("POST", "/source/open", { path: "a.md" }, ws, other)).status).toBe(409);
    expect((await fetch(`${base + ws}/source?path=a.md`)).status).toBe(400);

    // Saves and choices at the same time. Whatever wins, each note stays in its own project.
    let [mine, theirs] = [one, one] as string[];
    for (let i = 0; i < 15; i++) {
      const [a, , b] = await Promise.all([
        call("PUT", "/map", { revision: mine, map: { notes: [note("mine", `${i}`)], edges: [] } }),
        choose(i % 2 ? root : other),
        call("PUT", "/map", { revision: theirs, map: { notes: [note("theirs", `${i}`)], edges: [] } }, ws, other),
        call("PUT", "/links", { noteId: "mine", place: idea, on: true }),
        call("PUT", "/links", { noteId: "theirs", place: ws, on: true }, ws, other),
      ]);
      if (a!.status === 200) mine = a!.body.revision;
      if (b!.status === 200) theirs = b!.body.revision;
      expect([a!.status, b!.status].every((s) => s === 200 || s === 409)).toBe(true);
    }
    expect([mine, theirs]).not.toContain(one);
    expect((await loadMap(mapPath(root, home))).map.notes.map((n) => n.id)).toEqual(["mine"]);
    expect((await loadMap(mapPath(other, home))).map.notes.map((n) => n.id)).toEqual(["theirs"]);
    const rows = registry.getDatabase().prepare("select root, note_id from atlas_note_links").all() as { root: string; note_id: string }[];
    expect(rows.every((r) => r.root === (r.note_id === "mine" ? root : other))).toBe(true);
  });

  it("keeps the choice and the links when the server restarts, and sends no message", async () => {
    await choose();
    await call("PUT", "/map", { revision: "new", map: { notes: [note("n1", "비밀 생각")], edges: [] } });
    await call("PUT", "/links", { noteId: "n1", place: idea, on: true });
    const again = new Registry(path.join(dir, "registry.db"));
    try {
      expect(again.atlas.project(ws)).toBe(root);
      expect(again.atlas.links(ws, root, new Set(["n1"]))).toEqual([{ noteId: "n1", place: idea }]);
      expect(again.getDatabase().prepare("select count(*) as n from messages").get()).toEqual({ n: 0 });
    } finally {
      again.close();
    }
    for (const f of fs.readdirSync(dir).filter((f) => f.startsWith("registry"))) expect(fs.readFileSync(path.join(dir, f)).includes("비밀 생각")).toBe(false);
  });

  it("reports a map or folder it cannot read and leaves it alone", async () => {
    await choose();
    const file = mapPath(root, home);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "# My own notes\n");
    expect((await call("GET", "")).body).toMatchObject({ state: "unavailable", root });
    expect((await call("PUT", "/map", { revision: "new", map: { notes: [], edges: [] } })).status).toBe(409);
    expect(fs.readFileSync(file, "utf8")).toBe("# My own notes\n");
    fs.renameSync(root, path.join(home, "moved"));
    expect((await call("GET", "")).body.state).toBe("unavailable");
    fs.symlinkSync(path.join(home, "moved"), root);
    expect((await call("GET", "")).body.state).toBe("unavailable");
    expect((await call("GET", "/source?path=a.md")).status).toBe(409);
  });

  it("opens sources inside the project only", async () => {
    await choose();
    fs.writeFileSync(path.join(root, "notes.md"), "# 구청 회의\n\n본문");
    fs.writeFileSync(path.join(root, "dot.png"), Buffer.from([1, 2, 3]));
    fs.writeFileSync(path.join(root, "paper.pdf"), "x");
    fs.writeFileSync(path.join(root, ".env"), "KEY=1");
    fs.writeFileSync(path.join(root, "big.csv"), "가".repeat(400_000));
    fs.writeFileSync(path.join(home, "private.md"), "secret");
    fs.symlinkSync(path.join(home, "private.md"), path.join(root, "link.md"));
    const get = (p: string, from = "") => call("GET", `/source?path=${encodeURIComponent(p)}${from}`);
    expect((await get("notes.md")).body).toMatchObject({ path: "notes.md", title: "구청 회의", kind: "text", text: "# 구청 회의\n\n본문" });
    expect((await get("../notes.md", "&from=record")).body.path).toBe("notes.md");
    expect((await get("dot.png")).body).toMatchObject({ kind: "image", dataUrl: "data:image/png;base64,AQID" });
    expect((await get("paper.pdf")).body).toMatchObject({ kind: "other", title: "paper.pdf" });
    const big = (await get("big.csv")).body;
    expect(big.truncated).toBe(true);
    expect(big.text).toMatch(/^가+$/);
    for (const p of ["../private.md", "link.md", path.join(home, "private.md")]) {
      expect((await get(p)).status).toBe(403);
      expect((await call("POST", "/source/open", { path: p })).status).toBe(403);
    }
    for (const name of [".env", "a.constructor", "a.__proto__", "a.toString"]) {
      fs.writeFileSync(path.join(root, name), "KEY=1");
      expect((await get(name)).status).toBe(415);
      expect((await call("POST", "/source/open", { path: name })).status).toBe(415);
    }
    expect((await get("none.md")).status).toBe(404);
    expect(opened).toEqual([]);
    expect((await call("POST", "/source/open", { path: "paper.pdf" })).body).toMatchObject({ result: "opened" });
    expect(opened).toEqual([[path.join(root, "paper.pdf")]]);
  });

  it("answers wrong calls plainly", async () => {
    expect((await call("POST", "/map", {})).status).toBe(405);
    expect((await fetch(`${base + ws}/project`, { method: "PUT", body: "{}" })).status).toBe(415);
    expect((await call("PUT", "/links", { noteId: "a" })).status).toBe(400);
    expect((await fetch(`${base}nothing`)).status).toBe(418);
  });
});

describe("the two tables", () => {
  const withTables = (run: (db: DatabaseSync) => void) => {
    const registry = new Registry(path.join(dir, "registry.db"));
    try {
      registry.atlas.choose(registry.createWorkstream("Drains").id, root);
      run(registry.getDatabase());
    } finally {
      registry.close();
    }
  };

  it("pass the backup check, which refuses another shape", () => withTables((db) => {
    expect(() => verifyRegistryCore(db)).not.toThrow();
    db.exec("drop table atlas_projects; create table atlas_projects (workstream_id text primary key)");
    expect(() => verifyRegistryCore(db)).toThrow(/atlas_projects/);
  }));

  it.skipIf(!DatabaseSync.prototype.deserialize)("never enter a hub pairing", () => withTables((db) => {
    db.exec("delete from workstreams");
    db.prepare("VACUUM INTO ?").run(path.join(dir, "image.db"));
    expect(() => projectHubIdentity(fs.readFileSync(path.join(dir, "image.db")))).toThrow(/Unexpected hub/);
  }));
});

describe("history folder", () => {
  const folder = () => path.join(root, "project-history");
  it("is a real folder of the chosen project, and not the skill of that name", async () => {
    fs.writeFileSync(path.join(folder(), "2026-01-02_first.md"), "# First\n");
    expect(historyFolder(root)).toBe(folder());
    fs.symlinkSync(root, path.join(home, "alias"));
    expect(historyFolder(path.join(home, "alias"))).toBeNull();
    fs.writeFileSync(path.join(folder(), "SKILL.md"), "");
    expect(historyFolder(root)).toBeNull();
    expect(await loadRecords(root)).toEqual({ records: [], skipped: [] });
    fs.rmSync(folder(), { recursive: true });
    expect(historyFolder(root)).toBeNull();
    fs.writeFileSync(folder(), "a file");
    expect(historyFolder(root)).toBeNull();
    expect(await loadRecords(root)).toEqual({ records: [], skipped: [] });
  });
});

describe("Main handoff", () => {
  const input = { workstream: { id: "w", name: "Drains", workerRouting: undefined }, main: null, rootFinding: null, ideas: [], todos: [], workers: [], recentTurns: [], now: 1 } as unknown as Parameters<typeof buildMainHandoff>[0];
  it("names the history folder only when a project is chosen", () => {
    expect(buildMainHandoff(input).handoff).not.toContain("Project History");
    expect(buildMainHandoff({ ...input, historyFolder: "/p/project-history" }).handoff).toContain("/p/project-history");
  });
});
