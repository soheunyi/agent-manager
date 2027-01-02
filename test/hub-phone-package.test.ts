import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { loadResearchPage } from "../server/researchPage.ts";

const root = mkdtempSync(join(realpathSync(tmpdir()), "private-reader-"));
const page = join(root, "dist/phone-research");
const sums = join(root, "SHA256SUMS");
const load = () => loadResearchPage(root);

function inventory() {
  const files = ["index.html", ...["assets", "fonts"].flatMap(dir => readdirSync(join(page, dir)).map(n => dir + "/" + n))];
  const lines = files.map(name => {
    const hash = createHash("sha256").update(readFileSync(join(page, name))).digest("hex");
    return hash + "  dist/phone-research/" + name;
  });
  writeFileSync(sums, lines.join("\n") + "\n", { mode: 0o600 });
}

beforeAll(() => {
  execFileSync(process.execPath, ["node_modules/vite/bin/vite.js", "build", "--config", "vite.phone-research.config.ts", "--outDir", page], {
    env: { HOME: root, TMPDIR: root, PATH: "/usr/bin:/bin" }, stdio: "pipe",
  });
  inventory();
}, 20000);
afterAll(() => rmSync(root, { recursive: true, force: true }));

it("loads the exact Vite bytes for the private HTML, lazy formula, styles and fonts", () => {
  const { html, files } = load();
  expect(html).toEqual(readFileSync(join(page, "index.html"), "utf8"));
  expect(html).toContain("/phone/research/assets/");
  const types = new Map([["js", "text/javascript"], ["css", "text/css"], ["ttf", "font/ttf"],
    ["woff2", "font/woff2"], ["woff", "font/woff"], ["txt", "text/plain"]]);
  const names = ["assets", "fonts"].flatMap(dir => readdirSync(join(page, dir)).map(n => dir + "/" + n));
  expect([...files.keys()].sort()).toEqual(names.sort());
  expect(names.some(name => name.startsWith("assets/formula-"))).toBe(true);
  for (const name of names) {
    expect(files.get(name)?.type).toEqual(types.get(name.split(".").at(-1)!));
    expect(readFileSync(join(page, name)).equals(files.get(name)!.body)).toBe(true);
  }
  for (const key of ["index.html", "api/projects", "../web/index.html", "/phone/research/", "SHA256SUMS"]) expect(files.has(key)).toBe(false);
});

it("refuses a missing chunk, mismatched HTML, or additional script even with an updated inventory", () => {
  const chunk = readdirSync(join(page, "assets")).find(n => n.startsWith("formula-") && n.endsWith(".js"))!;
  const file = join(page, "assets", chunk), html = join(page, "index.html"), original = readFileSync(html, "utf8");
  const extra = join(page, "assets/index-AbCd1234.js");
  try {
    renameSync(file, join(root, "held"));
    try {
      expect(load).toThrow(/research page/);
      inventory();
      expect(load).toThrow(/research page/);
    } finally { renameSync(join(root, "held"), file); }
    inventory();
    writeFileSync(html, original.replaceAll("/phone/research/", "/"));
    expect(load).toThrow(/research page/);
    inventory();
    expect(load).toThrow(/research page/);
    writeFileSync(html, original);
    inventory();
    writeFileSync(extra, "not part of this page", { mode: 0o600 });
    expect(load).toThrow(/research page/);
    inventory();
    expect(load).toThrow(/research page/);
  } finally {
    rmSync(extra, { force: true });
    writeFileSync(html, original);
    inventory();
  }
});

it("refuses links, write access by others, unsafe names and duplicate rows", () => {
  const html = join(page, "index.html"), held = join(root, "held");
  renameSync(html, held);
  try {
    symlinkSync(held, html);
    expect(load).toThrow(/research page/);
  } finally { rmSync(html, { force: true }); renameSync(held, html); }
  for (const file of [html, sums]) {
    for (const mode of [0o620, 0o602]) {
      chmodSync(file, mode);
      try { expect(load).toThrow(/research page/); } finally { chmodSync(file, 0o600); }
    }
  }
  const lines = readFileSync(sums, "utf8");
  try {
    for (const path of ["../web/index.html", "api/projects", "assets/index.js.map", "index.html"]) {
      writeFileSync(sums, lines + "0".repeat(64) + "  dist/phone-research/" + path + "\n");
      expect(load).toThrow(/research page/);
    }
  } finally { writeFileSync(sums, lines); }
});
