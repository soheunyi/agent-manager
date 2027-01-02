import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encodeMap, mapPath } from "../server/researchMap.ts";
import { readResearchSource } from "../server/researchSource.ts";

let home: string;
let root: string;
let history: string;
let map: string;
const first = "2026-01-02_trial.md";
const old = "2026-01-02_[superseded]_trial.md";
const correction = "2026-03-10_revision.md";
const note = (id: string, text: string) => ({ id, text, x: 1, y: 1, color: "red", group: null, files: [], history: [] });
const view = { x: 0, y: 0, zoom: 1 };
const write = (name: string, text: string | Buffer) => writeFileSync(path.join(history, name), text);
const capture = () => readResearchSource(root, home);

beforeEach(() => {
  home = realpathSync(mkdtempSync(path.join(tmpdir(), "atlas-research-")));
  root = path.join(home, "example");
  history = path.join(root, "project-history");
  map = mapPath(root, home);
  mkdirSync(history, { recursive: true });
  mkdirSync(path.dirname(map), { recursive: true });
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

async function complete() {
  const result = await capture();
  if (result.state !== "complete") throw new Error(result.state);
  return result;
}

describe("the laptop research source", () => {
  it("keeps the full dated history, correction links and a separate current paragraph", async () => {
    for (let i = 0; i < 110; i++) write("2026-02-03_item-" + i + ".md", "# Test " + i);
    write(old, "# Initial\n[Revised](" + correction + ")");
    write(correction, "---\ndate: 2026-04-02\nsignificance: major\nrelated:\n  - " + first + "\n  - '" + old + "'\n---\n# Update\n\nChanged scope.");
    write("CURRENT.md", "# Now\n\n[요약](./" + first + "#scope)");
    write("README.md", "Other files do not belong here.");
    const { metadata, localText } = await complete();
    const rows = metadata.history!;
    expect(rows).toHaveLength(112);
    const initial = rows.at(-1)!;
    expect(initial.superseded).toBe(true);
    expect(localText(initial.id)).toContain(correction);
    expect(rows[0]).toMatchObject({
      date: "2026-04-02", significance: "major", superseded: false, related: { ids: [initial.id], unresolved: 0 },
    });
    expect(localText(rows[0]!.id)).toBe("# Update\n\nChanged scope.");
    expect(localText(metadata.current!.id)).toContain("요약");
    expect(metadata.current!.mentions.ids).toEqual([initial.id]);
    expect(initial.mentions.ids).toEqual([rows[0]!.id]);
    expect(metadata.notes).toBeNull();
  });

  it("keeps IDs through edits, map reordering and a superseded rename, without mutating the prior capture", async () => {
    const a = { ...note("alpha", "maybe"), history: ["project-history/" + first] };
    const b = note("beta", "other");
    const edges = [{ from: "alpha", to: "beta" }];
    write(first, "Before");
    writeFileSync(map, encodeMap({ notes: [a, b], edges, view }));
    const one = await complete();
    const original = one.metadata.history![0]!;
    const idea = one.metadata.notes![0]!;
    expect(idea).toMatchObject({ tentative: true, history: { ids: [original.id], unresolved: 0 } });
    expect(one.metadata.edges).toEqual([{ from: idea.id, to: one.metadata.notes![1]!.id }]);

    renameSync(path.join(history, first), path.join(history, old));
    write(old, "After");
    writeFileSync(map, encodeMap({ notes: [b, { ...a, text: "another possibility" }], edges, view }));
    const two = await complete();
    expect(two.metadata.history![0]).toMatchObject({ id: original.id, superseded: true });
    expect(two.metadata.history![0]!.digest).not.toBe(original.digest);
    expect(two.metadata.notes![1]).toMatchObject({ id: idea.id, history: idea.history });
    expect(two.localText(idea.id)).toBe("another possibility");
    expect(one.localText(idea.id)).toBe("maybe");
    expect(one.localText(original.id)).toBe("Before");
    expect(two.localText(original.id)).toBe("After");
  });

  it("reports deletions, unresolved references and the difference between empty and absent sources", async () => {
    write(first, "Initial");
    write("CURRENT.md", "First");
    writeFileSync(map, encodeMap({ notes: [{ ...note("a", "?"), history: [first] }], edges: [], view }));
    const one = await complete();
    rmSync(path.join(history, first));
    rmSync(path.join(history, "CURRENT.md"));
    const two = await complete();
    expect(two.metadata).toMatchObject({ history: [], current: null, notes: [{ history: { ids: [], unresolved: 1 } }] });
    expect(two.localText(one.metadata.history![0]!.id)).toBeUndefined();
    rmSync(map);
    rmSync(history, { recursive: true });
    expect((await complete()).metadata).toEqual({ history: null, current: null, mapDigest: null, notes: null, edges: null });
    rmSync(root, { recursive: true });
    expect((await capture()).state).toBe("incomplete");
  });

  it("only serializes structural metadata and never opens attachments, transcripts or linked files", async () => {
    const sensitive = "private-canary";
    const absolute = path.join(home, sensitive, first);
    const outside = "../" + sensitive + "/" + first;
    const transcript = path.join(root, "transcript.jsonl");
    writeFileSync(transcript, "chat-" + sensitive);
    write("attachment.md", "attachment-" + sensitive);
    write(first, "# " + absolute + "\nBearer " + sensitive);
    write("CURRENT.md", "[text](" + outside + ") [external](" + absolute + ")");
    write("2026-01-03_" + sensitive + ".md", "---\nrelated:\n  - " + absolute + "\n  - " + outside + "\n---\n# Text");
    const a = { ...note(absolute, "idea " + sensitive), files: [transcript, absolute], history: [outside, absolute, first],
      token: sensitive, extra: { transcript } };
    writeFileSync(map, encodeMap({ notes: [a], view, edges: [], token: sensitive }));
    const opened = vi.spyOn(fs, "open");
    const result = await complete();
    expect(opened.mock.calls.map(([file]) => file)).toEqual([
      path.join(history, first), path.join(history, "2026-01-03_" + sensitive + ".md"), path.join(history, "CURRENT.md"), map,
    ]);
    expect(result.metadata.current!.mentions.ids).toEqual([]);
    expect(result.metadata.history![0]!.related).toEqual({ ids: [], unresolved: 2 });
    expect(result.metadata.notes![0]!.history).toEqual({ ids: [result.metadata.history![1]!.id], unresolved: 2 });
    // Exact source bytes are local evidence, not a safe payload to send to the Hub.
    const raw = [...result.localFiles()].find((f) => f.name === "map.md")!.bytes!;
    expect(raw.includes(Buffer.from(absolute))).toBe(true);
    const serialized = JSON.stringify(result);
    for (const raw of [sensitive, home, "Bearer", "transcript", first, "attachment", "token", "..", "files"]) {
      expect(serialized).not.toContain(raw);
    }
  });

  it("still captures tentative Notes in a project without History", async () => {
    rmSync(history, { recursive: true });
    writeFileSync(map, encodeMap({ notes: [note("a", "Maybe")], edges: [], view }));
    const result = await complete();
    expect(result.metadata.history).toBeNull();
    expect(result.metadata.notes).toMatchObject([{ tentative: true }]);
    expect(result.localText(result.metadata.notes![0]!.id)).toBe("Maybe");
  });

  it("does not silently omit a dated file whose name cannot be represented safely", async () => {
    write("2026-01-03_two\nlines.md", "Example");
    expect(await capture()).toEqual({ state: "incomplete", reason: "unsafe" });
  });

  it("does not silently drop the end of a related list", async () => {
    write(first, "---\nrelated:\n  - " + correction + "\n\n  - 2026-01-01_another.md\n---\n# First");
    expect(await capture()).toEqual({ state: "incomplete", reason: "invalid" });
  });

  it("keeps error details and partial content local even when a file vanishes before open", async () => {
    write(first, "before");
    const open = fs.open;
    vi.spyOn(fs, "open").mockImplementationOnce((...args) => {
      rmSync(path.join(history, first));
      return open(...args);
    });
    expect(await capture()).toEqual({ state: "incomplete", reason: "unreadable" });
  });

  it("holds the precise bytes locally through later edits, including a BOM, front matter and CRLF", async () => {
    const bytes = Buffer.from("\uFEFF---\r\nsignificance: major\r\n---\r\n# Title\r\n");
    const rawMap = encodeMap({ notes: [note("n", "Private")], edges: [], view });
    write(first, bytes);
    writeFileSync(map, rawMap);
    const result = await complete();
    write(first, "Later");
    expect(result.metadata.history![0]!.digest).toBe(createHash("sha256").update(bytes).digest("hex"));
    expect(result.metadata.mapDigest).toBe(createHash("sha256").update(rawMap).digest("hex"));
    expect(result.localText(result.metadata.history![0]!.id)).toBe("# Title\n");
    const files = [...result.localFiles()];
    expect(files).toEqual([{ name: first, bytes }, { name: "map.md", bytes: rawMap }]);
    files[0]!.bytes!.fill(0);
    expect([...result.localFiles()][0]!.bytes).toEqual(bytes);
  });

  it("explicitly accounts for every permanent omission, without serializing the omitted names", async () => {
    const large = "2026-03-02_sensitive.md";
    write(first, "Preserved");
    write(large, Buffer.alloc(2_000_001));
    write(correction, Buffer.from([0xff]));
    write("CURRENT.md", "NUL\0");
    const result = await capture();
    if (result.state !== "partial") throw new Error(result.state);
    expect(result.omissions).toEqual(["too-large", "not-text", "not-text"]);
    expect(result.metadata.history).toHaveLength(1);
    expect([...result.localFiles()].slice(1)).toEqual([
      { name: large, omitted: "too-large" }, { name: correction, omitted: "not-text" },
      { name: "CURRENT.md", omitted: "not-text" },
    ]);
    expect(JSON.stringify(result)).not.toContain("sensitive");
  });

  it.each(["record", "current", "map", "history", "map parent", "hardlink"])("rejects a linked %s", async (kind) => {
    const target = path.join(home, "private");
    if (kind === "map parent" || kind === "history") {
      const folder = kind === "history" ? history : path.dirname(map);
      renameSync(folder, target);
      symlinkSync(target, folder);
    } else {
      writeFileSync(target, "Private");
      const file = kind === "map" ? map : path.join(history, kind === "current" ? "CURRENT.md" : first);
      if (kind === "hardlink") await fs.link(target, file);
      else symlinkSync(target, file);
    }
    const opened = vi.spyOn(fs, "open");
    const result = await capture();
    if (kind === "history" || kind === "map parent") expect(result).toEqual({ state: "incomplete", reason: "unsafe" });
    else expect(result).toMatchObject({ state: "partial", omissions: ["link"] });
    expect(opened).not.toHaveBeenCalled();
  });

  it.each(["map", "current", "date", "header", "inline", "ambiguous", "skill"])("does not publish a partial read on %s failure", async (kind) => {
    write(first, "Keep me local");
    if (kind === "map") writeFileSync(map, "broken map");
    if (kind === "current") write("CURRENT.md", "");
    if (kind === "date") write(correction, "---\ndate: /private/example\n---\n# Heading");
    if (kind === "header") write(correction, "---\nrelated:\n");
    if (kind === "inline") write(correction, "---\nrelated: [" + first + "]\n---\n# Unsupported");
    if (kind === "ambiguous") write(old, "Duplicate");
    if (kind === "skill") write("SKILL.md", "Not history");
    expect(await capture()).toEqual({ state: "incomplete", reason: expect.any(String) });
  });

  it.each(["edit", "delete", "add", "replace", "map change"])("rejects a mid-read %s without returning private diagnostics", async (kind) => {
    write(first, "before");
    utimesSync(path.join(history, first), 1, 1);
    write("CURRENT.md", "Now");
    writeFileSync(map, encodeMap({ notes: [], edges: [], view }));
    const open = fs.open;
    vi.spyOn(fs, "open").mockImplementation(async (...args) => {
      if (args[0] === map) {
        if (kind === "edit") write(first, "after!");
        if (kind === "delete") rmSync(path.join(history, "CURRENT.md"));
        if (kind === "add") write(correction, "new");
        if (kind === "replace") {
          write("temporary", "before");
          renameSync(path.join(history, "temporary"), path.join(history, first));
        }
        if (kind === "map change") writeFileSync(map, encodeMap({ notes: [note("a", "?")], edges: [], view }));
      }
      return open(...args);
    });
    expect(await capture()).toEqual({ state: "incomplete", reason: "changed" });
  });
});
