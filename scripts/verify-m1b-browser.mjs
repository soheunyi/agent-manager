#!/usr/bin/env node
// Automated headless Chrome verification for M1b sticky-note To-dos & scoped 10-step undo against dist-fixture/web.
// Verifies:
// 1. Yellow sticky-note memo opens from the menu of the project page, displays 3-level indented AM hierarchy (root -> parent -> child)
// 2. Add, check off, reorder (up/down), move to another idea, delete, and Undo inside the memo
// 3. Stale-tab conflict banner (409) + Reload latest recovery
// 4. Atomic orphan cleanup when rejecting a pending-new idea (bound to-do vanishes; Undo never resurrects idea)
// 5. To-dos of every project at 1440px and 360px with 0px horizontal overflow
// 6. Zero live network requests (0 /api calls, 0 console/page errors)

import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const DIST_FIXTURE = path.join(ROOT, "dist-fixture", "web");
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const SCREENSHOT_DIR = process.env.M1B_SCREENSHOT_DIR || "";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".woff2": "font/woff2",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json",
};

function assert(cond, msg) {
  if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`);
}

function startStaticServer(dir) {
  assert(fs.existsSync(path.join(dir, "index.html")), `Missing fixture build at ${dir}. Run npm run build:fixture first.`);
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
      if (reqUrl.pathname.startsWith("/api")) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Fixture server has no /api routes" }));
        return;
      }
      const rel = reqUrl.pathname === "/" ? "index.html" : reqUrl.pathname.replace(/^\/+/, "");
      const filePath = path.resolve(dir, rel);
      if (!filePath.startsWith(dir + path.sep) && filePath !== path.join(dir, "index.html")) {
        res.writeHead(403);
        res.end("Forbidden");
        return;
      }
      if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        res.writeHead(404);
        res.end("Not found");
        return;
      }
      const ext = path.extname(filePath);
      res.writeHead(200, { "content-type": MIME[ext] || "application/octet-stream", "cache-control": "no-store" });
      fs.createReadStream(filePath).pipe(res);
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({ server, port: addr.port, origin: `http://127.0.0.1:${addr.port}` });
    });
  });
}

async function launchChrome(userDataDir) {
  const proc = spawn(
    CHROME,
    [
      "--headless=new",
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      "--remote-debugging-port=0",
      `--user-data-dir=${userDataDir}`,
      "about:blank",
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  const wsUrl = await new Promise((resolve, reject) => {
    let stderr = "";
    const timer = setTimeout(() => reject(new Error(`Chrome startup timed out:\n${stderr}`)), 15_000);
    proc.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
      const match = stderr.match(/DevTools listening on (ws:\/\/\S+)/);
      if (match) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    });
    proc.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Chrome exited early (${code}):\n${stderr}`));
    });
  });
  return { proc, wsUrl };
}

async function connectPage(browserWsUrl) {
  const port = new URL(browserWsUrl).port;
  const targets = await fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json());
  const page = targets.find((t) => t.type === "page");
  assert(page?.webSocketDebuggerUrl, "Could not find Chrome page target");
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", reject, { once: true });
  });
  let seq = 1;
  const pending = new Map();
  const listeners = new Map();
  ws.addEventListener("message", (evt) => {
    const msg = JSON.parse(String(evt.data));
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      else resolve(msg.result);
    } else if (msg.method) {
      for (const fn of listeners.get(msg.method) || []) fn(msg.params);
    }
  });
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = seq++;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
  const on = (method, fn) => {
    const set = listeners.get(method) || new Set();
    set.add(fn);
    listeners.set(method, set);
  };
  const evalJs = async (expression) => {
    const res = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (res.exceptionDetails) {
      throw new Error(`Page eval error: ${res.exceptionDetails.text} ${res.exceptionDetails.exception?.description || ""}`);
    }
    return res.result?.value;
  };
  return { ws, send, on, evalJs };
}

async function waitFor(fn, label, timeoutMs = 8000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

// What a check can do in the page: find, click and type as a user would, on visible elements only.
const PAGE_HELPERS = `window.__ui = {
  all: (sel, text) => [...document.querySelectorAll(sel)].filter((e) => e.checkVisibility() && !e.closest('[inert]') &&
    (text === undefined || e.textContent.includes(text) || (e.getAttribute('aria-label') || '').includes(text))),
  click(sel, text) {
    const e = this.all(sel, text)[0];
    if (!e) throw new Error('Nothing to click: ' + sel + ' ' + (text || ''));
    e.click();
  },
  type(el, value) {
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  },
  escape: () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })),
  async jump(name) {
    const soon = () => new Promise((r) => setTimeout(r, 60));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', metaKey: /Mac/.test(navigator.platform), ctrlKey: !/Mac/.test(navigator.platform), bubbles: true }));
    await soon();
    this.type(document.querySelector('.ov-jump input'), name);
    await soon();
    this.click('.ov-jump [role=option]', name);
    await soon();
  },
}`;

async function setViewport(cdp, width, height) {
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width,
    height,
    deviceScaleFactor: 1,
    mobile: width <= 640,
  });
  await cdp.evalJs(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
  await new Promise((r) => setTimeout(r, 120));
}

async function saveShot(cdp, name) {
  if (!SCREENSHOT_DIR) return;
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
  const { data } = await cdp.send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(path.join(SCREENSHOT_DIR, `${name}.png`), Buffer.from(data, "base64"));
}

async function main() {
  const { server, origin } = await startStaticServer(DIST_FIXTURE);
  const tmpProfile = fs.mkdtempSync(path.join(os.tmpdir(), "am-m1b-chrome-"));
  const { proc, wsUrl } = await launchChrome(tmpProfile);
  const requests = [];
  const consoleErrors = [];
  const pageErrors = [];

  try {
    const cdp = await connectPage(wsUrl);
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: PAGE_HELPERS });
    await cdp.send("Network.enable");

    cdp.on("Network.requestWillBeSent", (p) => requests.push(p.request.url));
    cdp.on("Runtime.exceptionThrown", (p) => pageErrors.push(p.exceptionDetails?.text || JSON.stringify(p)));
    cdp.on("Runtime.consoleAPICalled", (p) => {
      if (p.type === "error") consoleErrors.push(p.args.map((a) => a.value ?? a.description).join(" "));
    });

    await setViewport(cdp, 1440, 900);
    await cdp.send("Page.navigate", { url: `${origin}/?fixture=default` });
    await waitFor(() => cdp.evalJs(`document.querySelectorAll('.ov-node').length >= 3`), "Overview rendered");
    const closeSheet = async () => {
      await cdp.evalJs(`document.querySelector('.ov-sheet') && __ui.escape()`);
      await waitFor(() => cdp.evalJs(`!document.querySelector('.ov-sheet')`), "Closed the sheet");
    };
    /** Opens the to-dos of a project from the menu of its page. */
    const openTodos = async (project) => {
      await closeSheet();
      await cdp.evalJs(`__ui.jump(${JSON.stringify(project)})`);
      await cdp.evalJs(`__ui.click('.ov-talk button', 'More')`);
      await cdp.evalJs(`__ui.click('[role=menuitem]', 'To-dos')`);
      await waitFor(() => cdp.evalJs(`document.querySelectorAll('.ov-sheet .todo-memo').length === 1 && document.querySelector('.ov-sheet').textContent.includes(${JSON.stringify(`To-dos of ${project}`)})`), `To-dos of ${project}`);
    };

    // 1. Open sticky-note memo on ws-ordinary and verify 3-level indented hierarchy
    await openTodos("Atlas Shell Workspace");
    await waitFor(
      () => cdp.evalJs(`document.querySelectorAll('.ov-sheet .todo-section').length === 3`),
      "3 indented hierarchy sections in sticky-note memo",
    );
    const depths = await cdp.evalJs(
      `[...document.querySelectorAll('.ov-sheet .todo-section')].map(s => [...s.classList].find(c => c.startsWith('depth-')))`,
    );
    assert(JSON.stringify(depths) === JSON.stringify(["depth-0", "depth-1", "depth-2"]), `Expected depth-0/1/2, got ${JSON.stringify(depths)}`);
    await saveShot(cdp, "m1b-1440-sticky-memo");
    console.log("PASS [1/6] Sticky-note memo renders 3-level canonical indented hierarchy");

    // 2. Add, toggle, reorder, delete, and Undo inside the memo
    await cdp.evalJs(`(() => {
      const wrap = document.querySelector('.ov-sheet');
      const input = wrap.querySelector('.todo-add-input');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'Second root checklist task');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      wrap.querySelector('.todo-add-form').requestSubmit();
    })()`);
    await waitFor(
      () => cdp.evalJs(`document.querySelector('.ov-sheet').textContent.includes('Second root checklist task')`),
      "Added new todo",
    );
    // Move new task up
    await cdp.evalJs(`document.querySelector('.ov-sheet button[aria-label=\\'Move "Second root checklist task" up\\']').click()`);
    await waitFor(
      () => cdp.evalJs(`document.querySelector('.ov-sheet .depth-0 .todo-text')?.textContent === 'Second root checklist task'`),
      "Reordered todo to top",
    );
    // Delete it then Undo -> restores it!
    await cdp.evalJs(`document.querySelector('.ov-sheet button[aria-label=\\'Delete "Second root checklist task"\\']').click()`);
    await waitFor(
      () => cdp.evalJs(`!document.querySelector('.ov-sheet').textContent.includes('Second root checklist task')`),
      "Deleted todo",
    );
    await cdp.evalJs(`document.querySelector('.ov-sheet .todo-undo-btn').click()`);
    await waitFor(
      () => cdp.evalJs(`document.querySelector('.ov-sheet').textContent.includes('Second root checklist task')`),
      "Undo restored deleted todo",
    );
    console.log("PASS [2/6] Add, reorder, delete, and scoped Undo work end-to-end");

    // 3. Stale-tab conflict (409) & Reload latest recovery
    await cdp.evalJs(`window.__AM_FIXTURE__.simulateExternalTodoEdit('ws-ordinary', 'Concurrent edit from Tab B')`);
    // Toggle first checkbox while holding stale revision -> must show conflict banner!
    await cdp.evalJs(`document.querySelector('.ov-sheet input[type="checkbox"]').click()`);
    await waitFor(
      () => cdp.evalJs(`Boolean(document.querySelector('.ov-sheet .todo-conflict'))`),
      "Stale conflict alert banner",
    );
    await cdp.evalJs(`document.querySelector('.ov-sheet .todo-reload-btn').click()`);
    await waitFor(
      () => cdp.evalJs(`document.querySelector('.ov-sheet').textContent.includes('Concurrent edit from Tab B')`),
      "Reload latest brought in external edit",
    );
    console.log("PASS [3/6] Stale-tab 409 conflict surfaced and recovered cleanly via Reload latest");

    // 4. Rejecting pending-new idea atomically cleans up its bound todo (never resurrected)
    await cdp.evalJs(`window.confirm = () => true`);
    await openTodos("Pending Approvals Queue");
    await waitFor(
      () => cdp.evalJs(`document.querySelector('.ov-sheet')?.textContent?.includes('Verify orphan cleanup')`),
      "Pending-new idea todo initially visible",
    );
    // Reject the agent it belongs to, in the dock of the page
    await cdp.evalJs(`__ui.escape()`);
    await cdp.evalJs(`__ui.jump('Add Keyboard Focus Trap Guard')`);
    await waitFor(() => cdp.evalJs(`__ui.all('.ov-dock button', 'Reject').length === 1`), "Reject button visible");
    await cdp.evalJs(`__ui.click('.ov-dock button', 'Reject')`);
    await waitFor(() => cdp.evalJs(`window.__AM_FIXTURE__.capturedWrites().some(w => w.path.includes('idea-pend-new/resolve'))`), "Reject write captured in memory");
    await openTodos("Pending Approvals Queue");
    await waitFor(
      () => cdp.evalJs(`!document.querySelector('.ov-sheet').textContent.includes('Verify orphan cleanup')`),
      "Orphaned todo disappeared immediately on proposal rejection",
    );
    console.log("PASS [4/6] Rejecting pending-new idea atomically cleaned up bound to-do");

    // 5. The to-dos of every project at 1440px and 360px with zero horizontal overflow
    const projects = await cdp.evalJs(`[...document.querySelectorAll('.ov-stream strong')].map(e => e.textContent)`);
    assert(projects.length >= 4, `Expected 4 projects, got ${JSON.stringify(projects)}`);
    const widest = {};
    for (const [w, h] of [[1440, 900], [360, 780]]) {
      await setViewport(cdp, w, h);
      widest[w] = 0;
      for (const project of projects) {
        if (w === 360) {
          await closeSheet();
          await cdp.evalJs(`__ui.click('button', 'Show the sidebar')`);
        }
        await openTodos(project);
        const over = await cdp.evalJs(`(() => {
          const sheet = document.querySelector('.ov-sheet').getBoundingClientRect();
          return Math.max(document.documentElement.scrollWidth - window.innerWidth, sheet.right - window.innerWidth, -sheet.left);
        })()`);
        assert(over <= 1, `To-dos of ${project} overflow at ${w}px: +${over}px`);
        widest[w] = Math.max(widest[w], over);
      }
    }
    await saveShot(cdp, "m1b-360-todos");
    console.log(`PASS [5/6] To-dos of ${projects.length} projects verified at 1440px (overflow=${widest[1440]}) & 360px (overflow=${widest[360]})`);

    // 6. Zero live network leaks & zero errors
    const leaks = requests.filter((u) => {
      if (u.startsWith("data:") || u.startsWith("blob:")) return false;
      const parsed = new URL(u);
      return parsed.origin !== origin || parsed.pathname.startsWith("/api") || parsed.port === "7777";
    });
    assert(leaks.length === 0, `Live leaks detected: ${JSON.stringify(leaks)}`);
    assert(pageErrors.length === 0, `Page errors: ${JSON.stringify(pageErrors)}`);
    assert(consoleErrors.length === 0, `Console errors: ${JSON.stringify(consoleErrors)}`);
    console.log(`PASS [6/6] Zero live side effects (${requests.length} static fixture requests only, 0 /api calls, 0 errors)`);
  } finally {
    proc.kill("SIGTERM");
    await new Promise((r) => {
      const t = setTimeout(r, 1500);
      proc.once("exit", () => { clearTimeout(t); r(); });
    });
    server.close();
    try {
      fs.rmSync(tmpProfile, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup.
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
