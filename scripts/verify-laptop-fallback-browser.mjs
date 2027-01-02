// Uses the built page for a laptop without its Hub in headless Chrome, with a profile of its own and a server made up
// here. It follows the routes of the laptop fallback server. No real project, key or server is touched.
// Run `npm run build:fallback` first. LAPTOP_FALLBACK_SHOTS=<folder> saves pictures.
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const dir = path.resolve(import.meta.dirname, "../dist/laptop-fallback");
const chrome = process.env.CHROME_BIN || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const shots = process.env.LAPTOP_FALLBACK_SHOTS;
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".woff2": "font/woff2" };
// What the real server can send with the page. The styles hold some fonts of the formulas themselves.
const POLICY = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const KEY = "invented-key-0123456789-0123456789";
assert(fs.existsSync(path.join(dir, "laptop-fallback.html")), "Run npm run build:fallback first.");

// The made-up server.
const note = (id, x, y, text, more = {}) => ({ id, text, x, y, color: "", group: null, files: [], history: [], ...more });
const record = (name, title, significance, body, more = {}) => ({ name, title, date: name.slice(0, 10), significance, superseded: false, related: [], body, ...more });
const project = (root, notes, records = []) => ({ state: "ready", root, project: path.basename(root), revision: "r1", map: { notes, edges: [] }, records, skipped: [], links: [] });
const world = {
  mode: "sealed",
  lock: false,
  loseAnswer: false,
  // The normal server takes over right after the next good health answer, and refuses with this.
  takeOver: 0,
  refuseWith: 404,
  projects: {
    "tides-1": project("/invented/tides", [
      note("n1", 0, 0, "Cold nights\nDoes the drift stay?", { history: ["2031-05-12_pressure.md"], files: ["data/nights.csv"] }),
      note("n2", 340, 0, "Files\n[inside](data/nights.csv), [odd kind](data/raw.xyz), [outside](/etc/elsewhere.md)"),
    ], [
      record("2031-05-12_pressure.md", "Correct for air pressure first", "major", "# Correct for air pressure first\n\nSee [the table](../data/nights.csv)."),
      record("2031-05-09_south.md", "Leave out the south gauge", "minor", "# Leave out the south gauge\n\nIt was moved."),
    ]),
    "ovens-2": project("/invented/ovens", [note("o1", 0, 0, "Timer idea")]),
  },
};
const asked = [];
const changedNormal = [];
const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  const headers = { "cache-control": "no-store", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff", "content-security-policy": POLICY };
  if (!url.pathname.startsWith("/api/")) {
    const file = path.join(dir, path.normalize(url.pathname === "/" ? "/laptop-fallback.html" : url.pathname));
    asked.push({ line: `${req.method} ${req.url}`, page: true });
    if (req.method !== "GET" || !file.startsWith(dir + path.sep) || !fs.existsSync(file)) return void res.writeHead(404).end();
    res.writeHead(200, { ...headers, "content-type": TYPES[path.extname(file)] ?? "application/octet-stream" });
    return void fs.createReadStream(file).pipe(res);
  }
  let text = "";
  req.on("data", (d) => (text += d));
  req.on("end", () => {
    const json = (code, body) => res.writeHead(code, { ...headers, "content-type": "application/json" }).end(JSON.stringify(body));
    asked.push({ line: `${req.method} ${url.pathname}`, query: url.search, body: text, mode: world.mode, auth: req.headers.authorization });
    if (req.headers.authorization !== `Bearer ${KEY}`) return json(401, { error: "unauthorized" });
    const line = `${req.method} ${url.pathname}`;
    const found = /^(GET|PUT|POST) \/api\/fallback\/atlas\/([\w-]+)(\/map|\/source|\/source\/open)?$/.exec(line);
    const at = found && world.projects[found[2]];
    // The normal server knows no fallback route. On its own routes it would accept a save.
    if (world.mode === "normal") {
      if (!url.pathname.startsWith("/api/fallback/")) changedNormal.push(line);
      return json(world.refuseWith, { error: world.refuseWith === 401 ? "unauthorized" : "not found" });
    }
    const sealed = world.mode === "sealed";
    if (line === "GET /api/fallback/health" && world.takeOver) Object.assign(world, { mode: "normal", refuseWith: world.takeOver, takeOver: 0 });
    if (line === "GET /api/fallback/health") return json(sealed ? 200 : 503, { ok: sealed, mode: "laptop-fallback", authority: "hub-sealed", capabilities: { notesRead: sealed, notesWrite: sealed, historyRead: sealed, sourceRead: sealed, sourceOpen: sealed }, projectCount: 2 });
    if (world.mode === "unsealed") return json(503, { error: "legacy registry is no longer sealed", code: "legacy_registry_unsealed" });
    if (line === "GET /api/fallback/projects") return json(200, { mode: "laptop-fallback", projects: Object.entries(world.projects).map(([projectId, p]) => ({ projectId, name: p.project, root: p.root, historyBound: true })) });
    if (!at) return json(403, { error: "disabled", code: "fallback_disabled" });
    if (!found[3] && found[1] === "GET") return json(200, at);
    if (found[3] === "/map" && found[1] === "PUT") {
      const sent = JSON.parse(text);
      if (sent.root !== at.root || sent.revision !== at.revision) return json(409, { error: "the map changed elsewhere. Nothing was saved" });
      if (world.lock) return json(503, { error: "another app is saving this map. Nothing was saved. Try again" });
      Object.assign(at, { map: sent.map, revision: `r${Number(at.revision.slice(1)) + 1}` });
      // It breaks off in the middle. Chrome would repeat a request without any answer by itself.
      if (world.loseAnswer) return void res.writeHead(200, { ...headers, "content-type": "application/json", "content-length": "99" }).write("{", () => res.destroy());
      return json(200, { revision: at.revision });
    }
    const wanted = found[3] === "/source" ? url.searchParams.get("path") : JSON.parse(text || "{}").path;
    if (!/nights\.csv$/.test(wanted ?? "")) return json(415, { error: "this kind of file cannot be shown" });
    if (found[3] === "/source/open") return json(200, { result: "opened" });
    return json(200, { path: "data/nights.csv", title: "nights.csv", modifiedAt: 1_935_000_000_000, kind: "text", text: "night,drift\n1,0.2" });
  });
});
await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
const origin = `http://127.0.0.1:${server.address().port}`;
const puts = () => asked.filter((a) => a.line.startsWith("PUT")).length;
const textOf = (id, n = 0) => world.projects[id].map.notes[n].text;

const profile = fs.mkdtempSync(path.join(os.tmpdir(), "am-laptop-fallback-"));
const proc = spawn(chrome, ["--headless=new", "--disable-gpu", "--no-first-run", "--use-mock-keychain", "--password-store=basic", "--disable-background-networking", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
try {
  const port = await new Promise((ok, no) => {
    let out = "";
    const timer = setTimeout(() => no(new Error(`Chrome did not start: ${out}`)), 15_000);
    proc.stderr.on("data", (d) => {
      const found = /listening on ws:\/\/[^:]+:(\d+)/.exec((out += d));
      if (found) { clearTimeout(timer); ok(found[1]); }
    });
  });
  const target = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((t) => t.type === "page");
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = no; });
  let seq = 0;
  const waiting = new Map(), problems = [], dialogs = [];
  const send = (method, params = {}) => new Promise((ok, no) => { waiting.set(++seq, [ok, no]); ws.send(JSON.stringify({ id: seq, method, params })); });
  ws.onmessage = ({ data }) => {
    const m = JSON.parse(data);
    if (m.id) { const [ok, no] = waiting.get(m.id); waiting.delete(m.id); return m.error ? no(new Error(m.error.message)) : ok(m.result); }
    if (m.method === "Runtime.exceptionThrown") problems.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text);
    if (m.method === "Log.entryAdded" && m.params.entry.source === "security") problems.push(m.params.entry.text.slice(0, 200));
    if (m.method === "Page.javascriptDialogOpening") {
      dialogs.push(m.params.type);
      void send("Page.handleJavaScriptDialog", { accept: true });
    }
  };
  for (const domain of ["Page", "Runtime", "Log"]) await send(`${domain}.enable`);
  const size = (width, height) => send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 2, mobile: false });
  const scheme = (value) => send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value }] });
  await size(1180, 760);
  const js = async (expression) => {
    const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, userGesture: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  };
  const text = () => js("document.body.innerText");
  const until = async (test, what) => {
    for (const end = Date.now() + 8000; Date.now() < end; await new Promise((ok) => setTimeout(ok, 50))) if (typeof test === "string" ? await js(test).catch(() => false) : await test()) return;
    throw new Error(`Timed out: ${what}. The page says: ${await text().catch(() => "nothing")}`);
  };
  const says = (words) => until(`document.body.innerText.includes(${JSON.stringify(words)})`, words);
  const press = async (words) => {
    await until(`[...document.querySelectorAll("button")].some((b) => !b.closest("[inert]") && (b.innerText.trim() === ${JSON.stringify(words)} || b.getAttribute("aria-label") === ${JSON.stringify(words)}))`, `button ${words}`);
    await js(`[...document.querySelectorAll("button")].find((b) => !b.closest("[inert]") && (b.innerText.trim() === ${JSON.stringify(words)} || b.getAttribute("aria-label") === ${JSON.stringify(words)})).click()`);
  };
  const enter = async (key) => {
    await until(`!!document.querySelector(".lf-key input")`, "field for the key");
    await js(`document.querySelector(".lf-key input").focus()`);
    await send("Input.insertText", { text: key });
    await js(`document.querySelector(".lf-key button").click()`);
  };
  const ready = () => until(`document.querySelectorAll(".rs-note").length > 0 && [...document.querySelectorAll(".react-flow__node")].every((n) => getComputedStyle(n).visibility === "visible")`, "notes");
  const load = async (where = "/") => {
    await js("window.__old = true");
    await send("Page.navigate", { url: origin + where });
    await until(`document.readyState === "complete" && !window.__old && !!document.querySelector(".lf")`, "page");
  };
  const mouse = async (x, y, button, clickCount) => {
    for (const type of ["mousePressed", "mouseReleased"]) await send("Input.dispatchMouseEvent", { type, x, y, button, clickCount });
  };
  /** Opens a note as the user does, and writes in it. It stays open. */
  const write = async (id, words) => {
    const place = () => js(`(() => { const r = document.querySelector('[data-id="${id}"] .rs-note-text')?.getBoundingClientRect(); return r ? [r.left + 8, r.top + 8] : null; })()`);
    // A line above the map that comes or goes moves the notes.
    let at = null;
    await until(async () => {
      const was = at;
      await new Promise((ok) => setTimeout(ok, 150));
      at = await place();
      return at !== null && String(at) === String(was);
    }, "notes that stand still");
    await mouse(...at, "left", 1);
    await mouse(...at, "left", 2);
    await until(`document.activeElement?.classList.contains("rs-edit")`, "open note");
    await js("document.activeElement.select()");
    await send("Input.insertText", { text: words });
  };
  const leave = () => js("document.activeElement.blur()");
  const shot = async (name) => {
    if (!shots) return;
    fs.mkdirSync(shots, { recursive: true });
    await js("document.fonts.ready.then(() => true)");
    fs.writeFileSync(path.join(shots, `${name}.png`), Buffer.from((await send("Page.captureScreenshot", { format: "png" })).data, "base64"));
  };

  const go = (n) => js(`(() => { const s = document.querySelector(".ov-pick select"); s.value = "${n}"; s.dispatchEvent(new Event("change", { bubbles: true })); })()`);
  // The stopped banner disappears when validation starts. Only a validated session offers the menu.
  const connected = () => until(`!!document.querySelector(".lf-top .ov-menu-text")`, "validated connection");

  // The key.
  await send("Page.navigate", { url: `${origin}/?token=${KEY}` });
  await until(`!!document.querySelector(".lf-key input")`, "first page");
  assert.equal(await js("location.search"), "", "A key stays in the address");
  assert.equal(asked.filter((a) => !a.page).length, 0, "Something was asked before the key");
  await shot("key");
  await enter("not-the-key");
  await says("This key is not accepted.");
  assert(!(await text()).includes("tides"));
  await enter(KEY);
  await ready();
  assert.equal(await js(`getComputedStyle(document.querySelector(".react-flow__attribution")).position`), "absolute", "The styles of the map are missing");
  await shot("notes");
  const kept = await js(`(async () => JSON.stringify([{ ...localStorage }, { ...sessionStorage }, document.cookie, await indexedDB.databases(), await caches.keys(), location.href, history.state, document.documentElement.outerHTML]))()`);
  assert(!kept.includes(KEY), "The key is kept somewhere");
  assert(!JSON.stringify(await js("({ ...localStorage })")).includes("Cold nights"), "Notes are kept in the browser");
  console.log("PASS the key is asked for, stays in memory, and is not taken from the address");

  // Nothing of agents, chats or other folders.
  await js(`document.querySelector('[data-id="n1"] .rs-pick').click()`);
  await press("More for this note");
  const all = `${await text()} ${await js(`[...document.querySelectorAll("button, a, [title], [aria-label]")].map((e) => [e.innerText, e.title, e.ariaLabel].join(" ")).join(" ")`)}`;
  for (const words of ["Add to message", "Mention in chat", "Link this note", "Agents map", "Show the conversation", "folder…", "Connect"]) assert(!all.includes(words), `The page offers: ${words}`);
  assert(!(await js(`[...document.querySelectorAll("button")].some((b) => b.innerText.trim() === "Agents")`)));
  await js(`document.querySelector('[data-id="n1"] .rs-note').dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 90, clientY: 200 }))`);
  assert.equal(await js(`document.querySelectorAll('[role="menuitem"]').length`), 2, "Another menu opened");
  await js(`document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`);
  assert.deepEqual(await js(`[...document.querySelectorAll('[data-id="n2"] .ov-file button')].map((b) => b.innerText)`), ["inside", "odd kind"], "A file outside the project can be opened");

  // History, and the files of the project.
  await press("Records and sources");
  await says("Leave out the south gauge");
  await shot("history");
  await js(`[...document.querySelectorAll(".rs-levels button")].find((b) => b.innerText.includes("Major")).click()`);
  await until(`!document.body.innerText.includes("Leave out the south gauge")`, "only major records");
  await press("Correct for air pressure first");
  await says("See the table.");
  await js(`document.querySelector(".rs-reader .ov-file button").click()`);
  await until(`!!document.querySelector(".rs-reader table td")`, "source");
  await press("Open in app");
  await until(() => asked.some((a) => a.line === "POST /api/fallback/atlas/tides-1/source/open"), "scoped open");
  for (let i = 0; i < 4 && (await js(`!!document.querySelector(".rs-reader")`)); i++) await js(`document.querySelector(".rs-reader .ov-tool").click()`);
  await js(`[...document.querySelectorAll('[data-id="n2"] .ov-file button')][1].click()`);
  await says("Not opened: this kind of file cannot be shown.");
  assert(!(await js(`[...document.querySelectorAll("button")].some((b) => b.innerText === "Open in app")`)), "The way around the project is offered");
  await js(`document.querySelector(".rs-reader .ov-tool").click()`);
  console.log("PASS history, its filter and project files work, and no way to agents, chats or other files is offered");

  // Edit, save, reload.
  await write("n1", "Warm nights too");
  await leave();
  await until(() => textOf("tides-1") === "Warm nights too", "saved note");
  assert.deepEqual(world.projects["tides-1"].map.notes[0].files, ["data/nights.csv"]);
  await load();
  assert(!(await text()).includes("Warm nights"), "Notes show without the key");
  await enter(KEY);
  await ready();
  await says("Warm nights too");
  // Saved, but the answer got lost. Then nothing is written twice, and nothing is taken for a conflict.
  world.loseAnswer = true;
  await write("n1", "Saved without an answer");
  await leave();
  await says("the server of this laptop does not answer");
  world.loseAnswer = false;
  const submitted = puts();
  await press("Look again");
  await connected();
  await until(`!document.querySelector(".rs-save")`, "lost receipt reconciled");
  assert.equal(puts(), submitted, "Reload repeated a committed edit");
  assert.equal(world.projects["tides-1"].revision, "r3");

  // Undo must stay at risk even when it restores the exact map from before the lost answer.
  world.loseAnswer = true;
  await js(`document.querySelector('[data-id="n1"] .rs-pick').click()`);
  await press("More for this note");
  await press("Delete note");
  await says("the server of this laptop does not answer");
  world.loseAnswer = false;
  const tides = world.projects["tides-1"];
  assert(!tides.map.notes.some(n => n.id === "n1"));
  await press("Undo the last map change (⌘Z)");
  await says("Saved without an answer");
  const atRisk = () => js(`!window.dispatchEvent(new Event("beforeunload", { cancelable: true }))`);
  assert(await atRisk(), "Undo was treated as saved before reconnect");
  await go(1);
  await until(`document.querySelector(".ov-pick").innerText.includes("tides, not saved")`, "unsaved Undo in another project");
  // A new History title proves the editor used the fresh view before we press Try again.
  tides.records[0].title = "After reconnect";
  await press("Look again");
  await connected();
  await go(0);
  await ready();
  await press("Records and sources");
  await says("After reconnect");
  await press("Notes");
  await says("Saved without an answer");
  await says("Your last change is not saved yet.");
  assert(await atRisk(), "Reload dropped Undo");
  assert.equal(puts(), submitted + 1, "Reload attempted to save Undo without a user retry");
  await shot("undo-after-reconnect");
  await press("Try again");
  await until(() => textOf("tides-1") === "Saved without an answer", "restored note saved on retry");
  await until(`!document.querySelector(".rs-save")`, "restored note settled");
  assert.equal(puts(), submitted + 2);
  assert(!(await atRisk()));
  console.log("PASS lost receipts reconcile without a duplicate save, and Undo survives switching and reconnect until explicit retry");
  // Another app holds the map for a moment.
  world.lock = true;
  await write("n1", "While another app saves");
  await leave();
  await says("Your last change is not saved yet.");
  world.lock = false;
  await press("Try again");
  await until(() => textOf("tides-1") === "While another app saves", "saved after the lock");
  console.log("PASS an edit is saved and there after a reload, also after a lost answer and a lock");

  // Another window saved in between.
  const at = world.projects["tides-1"];
  Object.assign(at, { revision: "r40", map: { ...at.map, notes: at.map.notes.map((n) => (n.id === "n1" ? { ...n, text: "From the other window" } : n)) } });
  await write("n1", "Mine, on the old version");
  await leave();
  await says("This map was changed in another window.");
  assert.equal(textOf("tides-1"), "From the other window");
  assert((await text()).includes("Mine, on the old version"));
  await shot("conflict");
  await press("Show the other version");
  await says("From the other window");
  assert.deepEqual(dialogs.splice(0), ["confirm"]);
  console.log("PASS a change elsewhere is not written over, and the user chooses");

  // The seal is lost, or the normal server takes over the address with the same key.
  for (const [mode, words] of [["unsealed", "is not set aside for the Hub any more"], ["normal", "another server answers"]]) {
    const mine = `Written when ${mode}`;
    await write("n1", mine);
    world.mode = mode;
    const [before, was] = [puts(), textOf("tides-1")];
    await leave();
    await says(words);
    await says("Your last change is not saved yet.");
    await press("Try again");
    await write("n1", `${mine}, and more`);
    await leave();
    // The page looks by itself when it gets the focus. Not while it is stopped.
    const quiet = asked.length;
    await js(`window.dispatchEvent(new Event("focus"))`);
    await new Promise((ok) => setTimeout(ok, 400));
    assert.deepEqual([puts(), textOf("tides-1"), asked.length], [before, was, quiet], `A stopped page asked or wrote (${mode})`);
    if (mode === "unsealed") await shot("stopped");
    assert((await text()).includes(`${mine}, and more`), "Words were lost");
    world.mode = "sealed";
    await press("Look again");
    await connected();
    assert.equal(puts(), before, "Something was written without the user");
    await press("Try again");
    await until(() => textOf("tides-1") === `${mine}, and more`, "saved after the seal is back");
  }
  console.log("PASS without the seal nothing is written, the words stay, and only the user starts again");

  // The same between the health answer and the save.
  for (const [code, words] of [[404, "another server answers"], [401, "the access key is not accepted any more"]]) {
    const mine = `Written before a ${code}`;
    await write("n1", mine);
    const [from, was] = [asked.length, textOf("tides-1")];
    world.takeOver = code;
    await leave();
    await says(words);
    await says("Your last change is not saved yet.");
    await press("Try again");
    await new Promise((ok) => setTimeout(ok, 300));
    const since = asked.slice(from).map((a) => `${a.mode} ${a.line}`);
    assert.deepEqual(since.slice(0, 2), ["sealed GET /api/fallback/health", "normal PUT /api/fallback/atlas/tides-1/map"], "The save did not meet the other server");
    assert.equal(since.filter((l) => l.includes("PUT")).length, 1, "The save was repeated");
    assert.deepEqual([changedNormal, textOf("tides-1")], [[], was], "The normal server was asked to change something");
    assert((await text()).includes(mine), "Words were lost");
    world.mode = "sealed";
    if (code === 401) await enter(KEY);
    else await press("Look again");
    await connected();
    await press("Try again");
    await until(() => textOf("tides-1") === mine, "saved after the takeover");
  }
  console.log("PASS a normal server that takes over between the health answer and the save gets nothing it can act on");

  // Words in a project out of sight, when only this save fails.
  world.lock = true;
  await write("n1", "Left while another app saves");
  await go(1);
  await until(`document.querySelector(".ov-pick").innerText.includes("tides, not saved")`, "mark after a failed save");
  await go(0);
  await says("Your last change is not saved yet.");
  world.lock = false;
  await press("Try again");
  await until(() => textOf("tides-1") === "Left while another app saves", "saved after coming back");
  // The same when the seal is lost.
  await write("n1", "Left open");
  world.mode = "unsealed";
  await go(1);
  await until(`document.querySelector(".ov-pick").innerText.includes("tides, not saved")`, "mark on the project out of sight");
  await go(0);
  await says("Left open");
  dialogs.length = 0;
  await load();
  assert.deepEqual(dialogs, ["beforeunload"], "The browser did not ask before the words were lost");
  world.mode = "sealed";
  await enter(KEY);
  await ready();
  console.log("PASS unsaved words in another project are marked, and the browser asks before it drops them");

  await size(390, 800);
  await until(`document.documentElement.scrollWidth <= innerWidth`, "narrow page");
  await scheme("dark");
  await shot("narrow-dark");

  const ALLOWED = /^(?:GET \/api\/fallback\/(?:health|projects)|GET \/api\/fallback\/atlas\/[\w-]+|PUT \/api\/fallback\/atlas\/[\w-]+\/map|GET \/api\/fallback\/atlas\/[\w-]+\/source|POST \/api\/fallback\/atlas\/[\w-]+\/source\/open)$/;
  assert.deepEqual(asked.filter((a) => !a.page && !ALLOWED.test(a.line)).map((a) => a.line), [], "Forbidden requests");
  assert.deepEqual(asked.filter((a) => a.page && !/^GET \/(?:assets\/|fonts\/|favicon\.ico|$|\?token=)/.test(a.line)).map((a) => a.line), [], "Other files");
  assert(!asked.some((a) => `${a.query ?? ""}${a.body ?? ""}`.includes(KEY)), "The key is in an address or a body");
  assert.deepEqual(changedNormal, [], "A route of the normal server was asked");
  const built = fs.readdirSync(path.join(dir, "assets")).filter((f) => f.endsWith(".js")).map((f) => fs.readFileSync(path.join(dir, "assets", f), "utf8")).join("");
  assert(!built.includes("Fixture Network Isolation"), "Invented data is in the page");
  assert.deepEqual(problems, [], "Errors on the page");
  console.log(`PASS only the six routes were asked, ${asked.filter((a) => !a.page).length} times, under a strict content policy and without an error`);
} finally {
  proc.kill("SIGTERM");
  await new Promise((ok) => { proc.exitCode !== null || proc.signalCode ? ok() : proc.once("exit", ok); setTimeout(ok, 2000).unref(); });
  server.closeAllConnections();
  server.close();
  fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
}
