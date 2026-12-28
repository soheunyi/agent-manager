// Opening a file that a chat linked to: a click may show things, and must never run them.

import fs from "node:fs";
import type http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { candidatePaths, handleOpenFileRoute, openFile, wayToOpen, type OpenFileRouteContext } from "../server/openFile.ts";

let dir: string;
let opened: string[][];
let refuse: (args: string[]) => boolean;
const deps = () => ({
  home: path.join(dir, "home"),
  open: async (args: string[]) => {
    if (refuse(args)) throw new Error("No application knows how to open it");
    opened.push(args);
  },
});
const put = (name: string, body = "x") => {
  const file = path.join(dir, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
  return file;
};

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "am-open-")));
  opened = [];
  refuse = () => false;
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("what a click may do", () => {
  it("opens documents, gives code to the text editor and only shows the rest", () => {
    for (const f of ["/a/main.pdf", "/a/PLOT.PNG", "/a/notes.md"]) expect(wayToOpen(f, "file")).toBe("open");
    for (const f of ["/a/run.py", "/a/job.sh", "/a/config.yaml"]) expect(wayToOpen(f, "file")).toBe("text");
    for (const f of ["/a/run.command", "/a/setup.pkg", "/a/disk.dmg", "/a/x.workflow", "/a/link.webloc", "/a/x.terminal", "/a/macro.xlsm", "/a/Makefile", "/a/report.pdf.app"]) {
      expect(wayToOpen(f, "file")).toBe("reveal");
    }
    expect(wayToOpen("/a/out", "folder")).toBe("open");
    expect(wayToOpen("/a/Tool.app", "folder")).toBe("reveal");
    expect(wayToOpen("/a/Tool", "bundle")).toBe("reveal");
  });

  it("judges the file behind a link, not the link's name", async () => {
    const script = put("evil.command");
    fs.symlinkSync(script, path.join(dir, "main.pdf"));
    expect(await openFile(path.join(dir, "main.pdf"), [], deps())).toEqual({ result: "revealed", path: script });
    expect(opened).toEqual([["-R", script]]);
  });

  it("hands over one absolute path, whatever is in the name", async () => {
    const odd = put("-a Calculator; $(touch x) `y`.pdf");
    expect((await openFile(odd, [], deps())).result).toBe("opened");
    expect(await openFile("run.py", [path.dirname(put("p/run.py"))], deps())).toMatchObject({ result: "opened" });
    expect(opened).toEqual([[odd], ["-t", path.join(dir, "p/run.py")]]);
  });

  it("shows a bundle without an extension in Finder", async () => {
    put("Tool/Contents/Info.plist");
    fs.mkdirSync(path.join(dir, "out"));
    await openFile(path.join(dir, "Tool"), [], deps());
    await openFile(path.join(dir, "out"), [], deps());
    expect(opened).toEqual([["-R", path.join(dir, "Tool")], [path.join(dir, "out")]]);
  });

  it("falls back to Finder when no app takes the file", async () => {
    refuse = (args) => args[0] !== "-R";
    const file = put("notes.md");
    expect(await openFile(file, [], deps())).toEqual({ result: "revealed", path: file });
  });

  it("says when nothing is there, and opens nothing", async () => {
    expect(await openFile("/no/such/main.pdf", [], deps())).toEqual({ result: "missing", path: "/no/such/main.pdf" });
    expect(opened).toEqual([]);
  });
});

describe("which path is meant", () => {
  it("looks in the home folder and in each project folder", () => {
    expect(candidatePaths("~/a/b.pdf", [], "/Users/sam")).toEqual(["/Users/sam/a/b.pdf"]);
    expect(candidatePaths("out/b.pdf", ["/w/one", "/w/two"], "/Users/sam")).toEqual(["/w/one/out/b.pdf", "/w/two/out/b.pdf"]);
  });

  it("refuses addresses, network paths, hidden characters and a relative path without a folder", () => {
    for (const bad of ["https://example.com/a.pdf", "file:///a.pdf", "smb://host/a.pdf", "x-apple.systempreferences:a", "//host/a.pdf", "~root/a.pdf", "/a/\u202efdp.app", "/a\n/b.pdf", " "]) {
      expect(() => candidatePaths(bad, ["/w"], "/h"), bad).toThrow();
    }
    expect(() => candidatePaths("b.pdf", [], "/h")).toThrow(/folder is not known/);
  });
});

describe("POST /api/open-file", () => {
  const call = async (body: unknown, more: Partial<OpenFileRouteContext> = {}, method = "POST", type = "application/json") => {
    let reply: { status: number; body: any } | null = null;
    const handled = await handleOpenFileRoute({
      agents: () => [
        { id: "here", key: "codex-app:1", projects: [dir] },
        { id: "there", key: "machine:other:codex-app:2", projects: [dir] },
      ],
      readJson: async () => body,
      sendJson: (_res, status, b) => { reply = { status, body: b }; },
      platform: "darwin", deps: deps(), ...more,
    }, { headers: { "content-type": type } } as http.IncomingMessage, {} as http.ServerResponse, new URL("http://x/api/open-file"), method);
    expect(handled).toBe(true);
    return reply!;
  };

  it("opens a path relative to the chat that wrote it", async () => {
    const file = put("out/main.pdf");
    expect(await call({ path: "out/main.pdf", agent: "here" })).toEqual({ status: 200, body: { result: "opened", path: file } });
  });

  it("opens nothing for a chat on another computer, off a Mac, or for a malformed request", async () => {
    const file = put("main.pdf");
    expect((await call({ path: file, agent: "there" })).status).toBe(409);
    expect((await call({ path: file }, { platform: "linux" })).status).toBe(501);
    expect((await call({ path: 3 })).status).toBe(400);
    expect((await call(null)).status).toBe(400);
    expect((await call({ path: file }, {}, "GET")).status).toBe(405);
    expect((await call({ path: file }, {}, "POST", "text/plain")).status).toBe(415);
    expect(opened).toEqual([]);
  });
});
