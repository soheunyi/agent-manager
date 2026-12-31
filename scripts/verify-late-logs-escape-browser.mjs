#!/usr/bin/env node
// Headless Chrome, synthetic data on a loopback port, real clicks and keys. Needs npm run build and build:fixture.
// 1. Answers about logs that arrive in the wrong order change neither the list, the tab nor the menu, and a log that
//    comes late does not take the user out of the conversation.
// 2. One press of Escape closes one thing. The agents map under it stays, with its view.

import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const TOKEN = "synthetic-late-logs";
const MIME = { ".html": "text/html; charset=utf-8", ".js": "application/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".woff2": "font/woff2", ".svg": "image/svg+xml" };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const assert = (ok, message) => {
  if (!ok) throw new Error(`ASSERTION FAILED: ${message}`);
};
async function until(check, label) {
  for (const end = Date.now() + 8000; Date.now() < end; await sleep(60)) if (await check()) return;
  throw new Error(`Timed out waiting for: ${label}`);
}

function serve(dir, api) {
  assert(fs.existsSync(path.join(dir, "index.html")), `Missing build at ${dir}`);
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname.startsWith("/api/")) return api(req, res, url);
    const file = path.join(dir, url.pathname === "/" ? "index.html" : url.pathname);
    if (!file.startsWith(dir + path.sep) || !fs.existsSync(file)) return res.writeHead(404).end();
    res.writeHead(200, { "content-type": MIME[path.extname(file)] ?? "application/octet-stream", "cache-control": "no-store" });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((done) => server.listen(0, "127.0.0.1", () => done({ origin: `http://127.0.0.1:${server.address().port}`, close: () => (server.closeAllConnections(), server.close()) })));
}

async function openBrowser() {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "am-late-logs-"));
  const proc = spawn(CHROME, ["--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
  const port = await new Promise((done, fail) => {
    let said = "";
    proc.stderr.on("data", (chunk) => {
      const found = /listening on ws:\/\/[^:]+:(\d+)/.exec((said += chunk));
      if (found) done(found[1]);
    });
    proc.once("exit", () => fail(new Error(said)));
  });
  const tab = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((t) => t.type === "page");
  const ws = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((done) => ws.addEventListener("open", done, { once: true }));
  const waiting = new Map(), errors = [];
  let n = 0;
  ws.addEventListener("message", ({ data }) => {
    const m = JSON.parse(data);
    if (m.id) m.error ? waiting.get(m.id)?.[1](new Error(m.error.message)) : waiting.get(m.id)?.[0](m.result);
    else if (m.method === "Runtime.exceptionThrown") errors.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text);
  });
  const send = (method, params = {}) => new Promise((done, fail) => {
    const id = ++n, late = setTimeout(() => fail(new Error(`No answer to ${method} ${JSON.stringify(params).slice(0, 200)}`)), 15_000);
    const end = (next) => (value) => (clearTimeout(late), waiting.delete(id), next(value));
    waiting.set(id, [end(done), end(fail)]);
    ws.send(JSON.stringify({ id, method, params }));
  });
  const run = async (expression) => {
    const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  };
  await send("Page.enable");
  await send("Runtime.enable");
  // With its cache, Chrome holds a second equal question back until the first is answered. Not every browser does.
  await send("Network.enable");
  await send("Network.setCacheDisabled", { cacheDisabled: true });
  // On screen, not behind something inert, and on top at its middle: only then can a user press it.
  await send("Page.addScriptToEvaluateOnNewDocument", { source: `window.__find = (sel, text) => [...document.querySelectorAll(sel)].filter((e) => e.checkVisibility() && !e.closest("[inert]") && (text === undefined || (e.getAttribute("aria-label") ?? "") === text || e.textContent.trim().startsWith(text)));` });
  const has = (sel, text) => run(`__find(${JSON.stringify(sel)}, ${JSON.stringify(text)}).length > 0`);
  const page = {
    run, has, errors,
    size: (width, height) => send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width <= 640 }),
    /** Opens a page afresh. Chrome drops a second navigation that is sent before the first is done. */
    async open(url) {
      await send("Page.navigate", { url: "about:blank" });
      await until(() => run(`location.href === "about:blank" && document.readyState === "complete"`), "blank page");
      await sleep(100);
      await send("Page.navigate", { url });
    },
    async click(sel, text) {
      await until(() => has(sel, text), `${sel} ${text ?? ""} to press`);
      // A menu takes a frame to find its place.
      let at;
      for (let i = 0; i < 20 && !at?.free; i++, await sleep(60)) at = await run(`(() => { const e = __find(${JSON.stringify(sel)}, ${JSON.stringify(text)})[0]; if (!e) return null; e.scrollIntoView({ block: "nearest" }); const r = e.getBoundingClientRect(), x = r.x + r.width / 2, y = r.y + r.height / 2, top = document.elementFromPoint(x, y); return { x, y, free: e.contains(top) || !!top?.contains(e), top: top?.outerHTML.slice(0, 160) }; })()`);
      assert(at?.free, `${sel} ${text ?? ""} at ${at?.x},${at?.y} is covered by ${at?.top}`);
      for (const type of ["mousePressed", "mouseReleased"]) await send("Input.dispatchMouseEvent", { type, x: at.x, y: at.y, button: "left", clickCount: 1 });
      await sleep(80);
    },
    async key(key, code, vk, modifiers = 0) {
      const text = key === "Enter" ? "\r" : undefined; // without its text, Enter presses no button
      for (const type of [text ? "keyDown" : "rawKeyDown", "keyUp"]) await send("Input.dispatchKeyEvent", { type, key, code, windowsVirtualKeyCode: vk, modifiers, text });
      await sleep(150);
    },
    write: (text) => send("Input.insertText", { text }),
    async quit() {
      ws.close();
      proc.kill();
      await new Promise((done) => proc.once("exit", done));
      fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
    },
  };
  page.escape = () => page.key("Escape", "Escape", 27);
  return page;
}

/** A server whose answers about logs can be held back. A held answer says what was true when it was asked for, as a slow one does. */
async function logServer() {
  const at = Date.UTC(2026, 11, 5, 16, 0, 0);
  const log = (id, workstreamId, ideaId, label) => ({ sourceId: id, workstreamId, ideaId, hostId: "local", rootId: "runs", relPath: `${label}.log`, kind: "text", label, createdAt: at, updatedAt: at, createdBy: "user" });
  const state = { sources: { one: [], two: [] }, hold: new Set(), held: [], log, made: 0 };
  const ids = ["one", "two"];
  const snapshot = {
    generatedAt: at, health: [], usage: [], rootFindings: {},
    agents: ids.map((id) => ({ id: `${id}-main`, key: `codex-app:${id}`, source: "codex-app", kind: "codex", title: `Chat of ${id}`, status: "active", projects: ["/workspace/synthetic"], lastActivityAt: at, role: "unassigned", roleNote: "", parentKey: null, parentSource: null, app: { id, model: "gpt-6.2-sol" } })),
    workstreams: ids.map((id) => ({ id, name: `Project ${id}`, mainId: `${id}-main`, threadIds: [`${id}-main`], coordinatorId: null })),
    ideas: [["one-a", "one", "First agent"], ["one-b", "one", "Second agent"], ["two-a", "two", "Other agent"]].map(([id, workstreamId, name]) => ({ id, workstreamId, parentId: workstreamId, name, description: "", status: "open", pending: null, proposedBy: null, latestFinding: null, findingCount: 0, createdAt: at, updatedAt: at })),
  };
  const server = await serve(path.join(ROOT, "dist", "web"), (req, res, url) => {
    if (url.pathname === "/api/events") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
      return res.write(`data: ${JSON.stringify(snapshot)}\n\n`);
    }
    const reply = (kind, data, status = 200) => {
      const body = JSON.stringify(data), answer = () => res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(body);
      if (state.hold.has(kind)) state.held.push({ kind, answer });
      else answer();
    };
    const list = url.pathname.match(/^\/api\/workstreams\/(\w+)\/experiment-logs$/), one = url.pathname.match(/^\/api\/experiment-logs\/([\w-]+)(\/tail)?$/);
    if (list && req.method === "GET") return reply("list", { workstreamId: list[1], remoteLogsEnabled: false, roots: [{ rootId: "runs", workstreamId: list[1], hostId: "local", label: "Local runs", enabled: true }], sources: state.sources[list[1]] });
    if (list) {
      let raw = "";
      req.on("data", (chunk) => (raw += chunk));
      return req.on("end", () => {
        const body = JSON.parse(raw), source = log(`made-${++state.made}`, list[1], body.ideaId ?? null, body.relPath);
        state.sources[list[1]] = [...state.sources[list[1]], source];
        reply("add", { source });
      });
    }
    if (one && req.method === "DELETE") {
      for (const id of ids) state.sources[id] = state.sources[id].filter((s) => s.sourceId !== one[1]);
      return reply("remove", { sourceId: one[1], deleted: true });
    }
    if (one) return reply(`tail ${one[1]}`, { status: "ok", text: `text of ${one[1]}`, bytesRead: 6, fileSize: 6, truncatedStart: false, truncatedLines: 0 });
    reply("other", {}, 404);
  });
  const release = async (kind) => {
    await until(() => state.held.some((h) => h.kind === kind), `a held answer: ${kind}`);
    state.hold.delete(kind);
    for (const h of state.held.splice(0)) (h.kind === kind ? h.answer() : state.held.push(h));
    await sleep(250);
  };
  return { ...server, state, release };
}

async function lateLogs(page, server, width) {
  const { state, release } = server, narrow = width < 841;
  const { click, has, escape, run } = page;
  const field = ".ov-talk textarea";
  const selected = (tab) => run(`__find(".ov-idea-head [role=tab][aria-selected=true]", ${JSON.stringify(tab)}).length === 1`);
  const go = async (project, agent) => {
    if (narrow) {
      await click("button", "Show the sidebar");
      if (!(await has(".ov-drawer h1", `Project ${project}`))) {
        await click(".ov-drawer .is-stream", `Project ${project}`);
        await until(() => has(".ov-talk"), "project open");
        await click("button", "Show the sidebar");
      }
      await click(".ov-drawer .ov-row", agent ?? "Main");
    } else {
      if (!(await has(".ov-stream.is-open", `Project ${project}`))) await click(".ov-stream button", `Project ${project}`);
      if (agent) await click(".ov-node, .ov-node button", agent);
      else if (await has(".ov-talk button", "Main")) await click(".ov-talk button", "Main");
    }
    if (agent) await until(() => has(".ov-idea-head h1", agent), `${agent} open`);
  };
  const items = async (project, label) => {
    if (label === "More") await click(".ov-talk button", "More");
    else {
      if (narrow) await click("button", "Show the sidebar");
      await click("button", narrow ? "Edit project" : `Edit Project ${project}`);
    }
    return run(`__find("[role=menuitem] .ov-menu-label").map((e) => e.textContent)`);
  };
  /** What the pages say about logs: the entry in the menu, and the way to the first log. */
  const said = async (project) => {
    const more = (await items(project, "More")).includes("Experiment logs");
    await escape();
    const add = (await items(project, "Edit")).includes("Add experiment log…");
    await escape();
    if (narrow) await escape();
    return more && !add ? "logs" : add && !more ? "none" : `more=${more} add=${add}`;
  };
  const openForm = async (project) => {
    await items(project, "Edit");
    await click("[role=menuitem]", "Add experiment log…");
    await until(() => has(".ov-sheet .exp-logs-form button", "Register"), "form for a log");
  };
  const add = async (name, agent) => {
    await click(".exp-logs-form input");
    await page.write(name);
    if (agent) await run(`(() => { const s = [...document.querySelectorAll(".exp-logs-form select")].at(-1); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(s, ${JSON.stringify(agent)}); s.dispatchEvent(new Event("change", { bubbles: true })); })()`);
    await click(".exp-logs-form button", "Register");
  };
  const listed = () => run(`__find(".exp-log-label").map((e) => e.textContent)`);
  const start = async (one, two = []) => {
    state.hold.clear();
    for (const h of state.held.splice(0)) h.answer();
    state.sources = { one, two };
    await page.open(`${server.origin}/?token=${TOKEN}`);
    await until(() => has(".ov-talk"), "page open");
    await go("one");
  };
  const first = state.log("first", "one", "one-a", "first"), second = state.log("second", "one", "one-a", "second");
  const say = (text) => `${width}px: ${text}`;

  // A slow refresh, answered after a log was added.
  await start([]);
  await until(async () => (await said("one")) === "none", "no logs known");
  await openForm("one");
  state.hold.add("list");
  await click(".exp-logs button", "Refresh");
  await until(() => state.held.length === 1, "refresh on its way");
  const stale = state.held.splice(0);
  state.hold.clear();
  await add("run/new.log");
  await until(async () => (await listed()).length === 1, "new log listed");
  for (const h of stale) h.answer();
  await sleep(250);
  assert((await listed()).length === 1, say("an old refresh took a new log out of the list"));
  await escape();
  assert((await said("one")) === "logs", say("an old refresh took a new log out of the menu"));

  // The same after the last log was removed.
  await click(".ov-talk button", "More");
  await click("[role=menuitem]", "Experiment logs");
  await until(async () => (await listed()).length === 1, "log listed again");
  state.hold.add("list");
  await click(".exp-logs button", "Refresh");
  await until(() => state.held.length === 1, "refresh on its way");
  const older = state.held.splice(0);
  state.hold.clear();
  await click(".exp-log-remove", "Remove");
  await until(async () => (await listed()).length === 0, "log removed");
  for (const h of older) h.answer();
  await sleep(250);
  assert((await listed()).length === 0, say("an old refresh brought a removed log back"));
  await escape();
  assert((await said("one")) === "none", say("an old refresh brought the menu entry back"));

  // The panel closed before its first answer, opened again, a log added, and only then the first answer.
  await start([]);
  await until(async () => (await said("one")) === "none", "no logs known");
  state.hold.add("list");
  await items("one", "Edit");
  await click("[role=menuitem]", "Add experiment log…");
  await until(() => state.held.length === 1, "first answer on its way");
  const closed = state.held.splice(0);
  await escape();
  assert(!(await has(".ov-sheet")), say("the panel stayed open"));
  state.hold.clear();
  await openForm("one");
  await add("run/again.log");
  await until(async () => (await listed()).length === 1, "log listed after opening again");
  for (const h of closed) h.answer();
  await sleep(250);
  assert((await listed()).length === 1, say("the answer to a closed panel changed the open one"));
  await escape();
  assert((await said("one")) === "logs", say("the answer to a closed panel changed the menu"));

  // A log added while the user goes to another project and back. The answer comes last.
  await start([]);
  await until(async () => (await said("one")) === "none", "no logs known");
  await openForm("one");
  state.hold.add("add");
  await add("run/slow.log");
  await until(() => state.held.length === 1, "registration on its way");
  await escape();
  await go("two");
  assert((await said("two")) === "none", say("another project shows logs that are not its own"));
  state.hold.add("list");
  await release("add");
  assert((await said("two")) === "none", say("a late answer reached another project"));
  state.hold.delete("list");
  for (const h of state.held.splice(0)) h.answer();
  await go("one");
  await until(async () => (await said("one")) === "logs", "the new log after coming back");

  // Logs were chosen in this agent before, and there are none now. One that comes late must not take the user there.
  await start([first]);
  await go("one", "First agent");
  await click(".ov-idea-head [role=tab]", "Logs");
  await until(() => has(".ov-logs .exp-log-label", "first"), "logs of the agent");
  state.sources.one = [];
  await go("one", "Second agent");
  await until(async () => (await said("one")) === "none", "logs gone");
  state.sources.one = [first];
  state.hold.add("list");
  await go("one", "First agent");
  assert(await selected("Conversation"), say("an agent without logs opened at them"));
  await click(field);
  await page.write("half a thought");
  await release("list");
  await until(() => has(".ov-idea-head [role=tab]", "Logs"), "Logs tab for the late log");
  assert(await selected("Conversation"), say("a late log took the user out of the conversation"));
  assert(await run(`document.activeElement === __find(${JSON.stringify(field)})[0] && document.activeElement.value === "half a thought"`), say("a late log took the draft or the cursor"));
  await click(".ov-idea-head [role=tab]", "Logs");
  await until(() => has(".ov-logs .exp-log-label", "first"), "logs chosen by the user");
  await click(".exp-log-remove", "Remove");
  await until(async () => (await listed()).length === 0, "last log removed");
  assert(await selected("Logs"), say("removing the last log closed the tab the user chose"));

  // The first log of this agent, added from here: the conversation stays as well.
  await go("one", "Second agent");
  await go("one", "First agent");
  assert(await selected("Conversation"), say("the empty tab came back"));
  await openForm("one");
  await add("run/mine.log", "one-a");
  await until(async () => (await listed()).length === 1, "first log of the agent");
  await escape();
  assert((await has(".ov-idea-head [role=tab]", "Logs")) && (await selected("Conversation")), say("adding a log left the conversation"));
  assert(await run(`__find(${JSON.stringify(field)})[0].value === "half a thought"`), say("adding a log lost the draft"));

  // Two logs: the text of the one chosen first arrives last.
  await start([first, second]);
  state.hold.add("tail first");
  await click(".ov-talk button", "More");
  await click("[role=menuitem]", "Experiment logs");
  await until(() => state.held.some((h) => h.kind === "tail first"), "first text on its way");
  await click(".exp-log-select", "second");
  await until(() => has(".exp-log-pre", "text of second"), "text of the second log");
  await release("tail first");
  assert(await has(".exp-log-pre", "text of second"), say("the text of another log stands under this one"));
  await escape();
}

async function oneEscape(page, origin, width) {
  // On a wide page the map stands beside the conversation, and Escape has no map to leave.
  const { click, has, escape, run } = page, narrow = width < 841, beside = width >= 900;
  const say = (text) => `${width}px: ${text}`;
  const map = () => run(`(() => { const on = __find('.ov-group[aria-label="Map"] [aria-pressed=true]')[0]; return on ? on.textContent : null; })()`);
  // The agents map, with its place and zoom.
  const view = () => run(`[...document.querySelectorAll(".ov-map-pane .ideas:not(.rs-map) .react-flow__viewport")].at(-1)?.style.transform ?? null`);
  const alone = () => run(`document.querySelector(".ov-map-pane")?.classList.contains("is-map") ?? false`);
  const pick = async (mode) => {
    await click('.ov-group[aria-label="Map"] button', mode);
    await until(async () => (await map()) === mode, `${mode} shown`);
  };
  const openMap = async (mode) => {
    if (beside) return pick(mode);
    if (narrow) {
      await click("button", "Show the sidebar");
      await click(".ov-drawer .ov-row", "Map");
    } else await click(".ov-talk button", "Show map");
    await until(alone, "map alone on the page");
    await pick(mode);
    await sleep(500);
  };
  const stays = async (closed, what) => {
    assert(!(await has(closed)), say(`${what}: Escape did not close it`));
    assert((beside || (await alone())) && (await map()) === mode, say(`${what}: Escape left the map too`));
    assert((await view()) === before, say(`${what}: the map moved`));
  };
  let mode = "Agents", before;
  const edit = async () => {
    if (narrow) await click("button", "Show the sidebar");
    await click(narrow ? ".ov-drawer button" : ".ov-stream.is-open + * button, .ov-stream button", narrow ? "Edit project" : "Edit Bird-call detection in noisy field recordings");
  };
  await page.open(`${origin}/?fixture=research`);
  await until(async () => (beside ? (await map()) !== null : (await has("button", narrow ? "Show the sidebar" : "Show map")) || (await alone())), "research project");
  if (await alone()) {
    await click("button", "Show the conversation");
    await until(async () => !(await alone()), "conversation");
  }

  await openMap("Notes");
  await pick("Agents");
  await sleep(400);
  before = await view();
  assert(before, say("no agents map"));
  if (narrow) {
    await click("button", "Show the sidebar");
    await until(() => has(".ov-drawer"), "sidebar");
    await escape();
    await stays(".ov-drawer", "sidebar");
  }
  await edit();
  await until(() => has("[role=menu]"), "menu");
  await escape();
  if (narrow) {
    assert((await has(".ov-drawer")) && !(await has("[role=menu]")), say("menu in the sidebar: Escape closed more or less than the menu"));
    await escape();
  }
  await stays("[role=menu], .ov-drawer", "menu");
  await edit();
  // By key: in a middle-sized window the top bar of the agents map covers this menu.
  await page.key("ArrowDown", "ArrowDown", 40);
  assert(await run(`document.activeElement?.textContent.startsWith("Change the Main chat")`), say("the arrow key did not reach the entry"));
  await page.key("Enter", "Enter", 13);
  await until(() => has(".ov-sheet"), "sheet");
  await escape();
  if (narrow) {
    assert((await has(".ov-drawer")) && !(await has(".ov-sheet")), say("sheet over the sidebar: Escape closed more or less than the sheet"));
    await escape();
  }
  await stays(".ov-sheet, .ov-drawer", "sheet");
  const mac = await run(`/Mac/.test(navigator.platform)`);
  await page.key("k", "KeyK", 75, mac ? 4 : 2);
  await until(() => has(".ov-jump"), "jump list");
  await escape();
  await stays(".ov-jump", "jump list");
  await page.key("k", "KeyK", 75, mac ? 4 : 2);
  await click(".ov-jump-list [role=group] > p");
  await escape();
  await stays(".ov-jump", "jump list without its field");
  await click("button", "New agent");
  await until(() => run(`document.activeElement?.matches(".ov-map-pane input, .ov-map-pane textarea")`), "name of a new agent");
  await escape();
  assert((beside || (await alone())) && (await map()) === "Agents", say("the name of a new agent: Escape left the map too"));
  await sleep(500);

  // The end of a composition is not a press of Escape.
  await run(`document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", isComposing: true, bubbles: true }))`);
  await sleep(150);
  assert((beside || (await alone())) && (await map()) === "Agents", say("the Escape of an input method left the map"));
  if (beside) {
    before = await view();
    await escape();
    return stays("[role=menu], .ov-sheet, .ov-jump", "nothing open");
  }

  // With nothing in front the map is left as before, also right after a switch from the notes.
  await escape();
  await until(async () => !(await alone()), "conversation after Escape");
  await openMap("Notes");
  await click('.ov-group[aria-label="Map"] button', "Agents");
  await escape();
  await until(async () => !(await alone()), "conversation right after a switch");

  // From the notes Escape leads nowhere, also after it closed something there.
  await openMap("Notes");
  mode = "Notes";
  before = await view();
  if (narrow) {
    await click("button", "Show the sidebar");
    await escape();
    await stays(".ov-drawer", "sidebar over the notes");
  }
  await escape();
  assert((await alone()) && (await map()) === "Notes", say("Escape led away from the notes"));
}

const logs = await logServer();
const fixture = await serve(path.join(ROOT, "dist-fixture", "web"), (_req, res) => res.writeHead(404).end());
const page = await openBrowser();
try {
  for (const [width, height] of [[390, 844], [1440, 900]]) {
    await page.size(width, height);
    await lateLogs(page, logs, width);
  }
  console.log("PASS late answers about logs change no list, tab, menu, draft or other project (390px and 1440px)");
  for (const [width, height] of [[390, 844], [860, 800], [1440, 900]]) {
    await page.size(width, height);
    await oneEscape(page, fixture.origin, width);
  }
  console.log("PASS one press of Escape closes one thing, and the map under it stays as it was (390px, 860px and 1440px)");
  assert(page.errors.length === 0, `Page errors: ${page.errors.join("\n")}`);
} finally {
  await page.quit();
  logs.close();
  fixture.close();
}
