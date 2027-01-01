#!/usr/bin/env node
// Headless Chrome, synthetic data on a loopback port, real clicks and keys. Needs npm run build:fixture.
// One press of Escape closes one thing. The agents map under it stays, with its view.

import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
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
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "am-escape-"));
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

const fixture = await serve(path.join(ROOT, "dist-fixture", "web"), (_req, res) => res.writeHead(404).end());
const page = await openBrowser();
try {
  for (const [width, height] of [[390, 844], [860, 800], [1440, 900]]) {
    await page.size(width, height);
    await oneEscape(page, fixture.origin, width);
  }
  console.log("PASS one press of Escape closes one thing, and the map under it stays as it was (390px, 860px and 1440px)");
  assert(page.errors.length === 0, `Page errors: ${page.errors.join("\n")}`);
} finally {
  await page.quit();
  fixture.close();
}
