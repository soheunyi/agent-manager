// Read the checked package once. No request path is ever resolved against the filesystem.
// The return value structurally implements ResearchPage in the separate research entry.
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { extname, join } from "node:path";

const base = "/phone/research/";
const prefix = "dist/phone-research/";
const types = new Map([
  [".js", "text/javascript"], [".css", "text/css"], [".woff2", "font/woff2"],
  [".woff", "font/woff"], [".ttf", "font/ttf"], [".txt", "text/plain"],
]);
const fonts = [
  "atkinson-hyperlegible-mono-latin-ext.woff2", "atkinson-hyperlegible-mono-latin.woff2",
  "atkinson-hyperlegible-next-latin-ext.woff2", "atkinson-hyperlegible-next-latin.woff2",
  "atkinsonhyperlegiblemono-OFL.txt", "atkinsonhyperlegiblenext-OFL.txt",
];

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("Invalid private research page");
}

export function phoneFile(name: string) {
  return name === "index.html" || fonts.some(font => name === "fonts/" + font) ||
    /^assets\/(?:(?:index|formula)-[\w-]{8}\.(?:js|css)|copy-tex-[\w-]{8}\.js|KaTeX_[\w-]+-[\w-]{8}\.(?:woff2?|ttf))$/.test(name);
}

function safe(path: string, folder: boolean) {
  const s = lstatSync(path);
  check(s.uid === process.getuid?.() && !(s.mode & 0o022) && realpathSync.native(path) === path);
  check(folder ? s.isDirectory() : s.isFile() && s.nlink === 1);
  return s;
}

function read(file: string) {
  const before = safe(file, false);
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const s = fstatSync(fd);
    check(s.dev === before.dev && s.ino === before.ino && s.size > 0 && s.size <= 2_000_000 && !(s.mode & 0o022));
    const data = readFileSync(fd);
    check(data.length === s.size);
    return data;
  } finally { closeSync(fd); }
}

function load(root: string) {
  const page = join(root, "dist/phone-research");
  for (const dir of [root, join(root, "dist"), page, join(page, "assets"), join(page, "fonts")]) safe(dir, true);
  const expected = new Map<string, string>();
  for (const line of read(join(root, "SHA256SUMS")).toString().trimEnd().split("\n")) {
    const row = /^([a-f0-9]{64})  ([A-Za-z0-9._/-]+)$/.exec(line);
    check(row);
    if (!row[2]!.startsWith(prefix)) continue;
    const name = row[2]!.slice(prefix.length);
    check(phoneFile(name) && !expected.has(name));
    expected.set(name, row[1]!);
  }
  check(expected.size <= 128);
  const top = readdirSync(page).sort();
  check(top.length === 3 && top[0] === "assets" && top[1] === "fonts" && top[2] === "index.html");
  const disk = ["index.html", ...["assets", "fonts"].flatMap(dir => readdirSync(join(page, dir)).map(name => dir + "/" + name))];
  check(disk.length === expected.size && disk.every(name => expected.has(name)));

  const files = new Map<string, { type: string; body: Uint8Array }>();
  function asset(name: string) {
    const digest = expected.get(name);
    check(digest);
    const data = read(join(page, name));
    check(createHash("sha256").update(data).digest("hex") === digest);
    if (name !== "index.html") files.set(name, { type: types.get(extname(name))!, body: data });
    return data;
  }
  // Only the entry points in this HTML, their lazy chunks and their font files.
  const text = (name: string) => new TextDecoder("utf-8", { fatal: true }).decode(asset(name));
  const html = text("index.html");
  const links = Array.from(html.matchAll(/(?:src|href)="([^"]+)"/g), match => match[1]!);
  const one = (names: string[], pattern: RegExp) => {
    const found = names.filter(n => pattern.test(n));
    check(found.length === 1);
    return found[0]!;
  };
  check(links.length === 3 && links.includes("data:,") && links.every(n => n === "data:," || n.startsWith(base)));
  const entries = links.map(n => n.slice(base.length));
  const js = one(entries, /^assets\/index-[\w-]{8}\.js$/);
  const css = one(entries, /^assets\/index-[\w-]{8}\.css$/);
  check(html.includes('src="' + base + js + '"') && html.includes('href="' + base + css + '"'));
  const entry = text(js);
  const assets = [...expected.keys()];
  const formula = one(assets, /^assets\/formula-.*\.js$/);
  const styles = one(assets, /^assets\/formula-.*\.css$/);
  const copy = one(assets, /^assets\/copy-tex-/);
  check(entry.includes(base) && entry.includes(formula) && entry.includes(styles));
  const lazy = text(formula);
  check(lazy.includes("./" + copy.slice(7)) && lazy.includes("./" + js.slice(7)));
  asset(copy);
  for (const sheet of [css, styles]) {
    for (const [, url] of text(sheet).matchAll(/url\(([^)]+)\)/g)) {
      if (url!.startsWith("data:font/")) continue;
      check(url!.startsWith(base) && /\.(woff2?|ttf)$/.test(url!));
      asset(url!.slice(base.length));
    }
  }
  for (const font of fonts) {
    if (font.endsWith(".txt")) asset("fonts/" + font);
    else check(files.has("fonts/" + font));
  }
  check(files.size + 1 === expected.size);
  return { html, files };
}

export function loadResearchPage(releaseRoot: string) {
  try { return load(releaseRoot); }
  catch { throw new Error("Missing, unsafe or mismatched private research page. Verify the approved Hub archive."); }
}
