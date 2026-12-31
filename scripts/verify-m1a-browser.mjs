#!/usr/bin/env node
// Automated headless Chrome verification for M1a fixture-only preview.
// Serves ONLY dist-fixture/web on an ephemeral loopback port with NO /api route and asserts:
// - Fail-closed behavior on missing fixture dataset
// - Zero live network requests (no /api/*, no port 7777) and zero page/console errors
// - 360px / 540px / 840px / 900px / 1120px / 1440px responsive layout & zero horizontal overflow
// - The details of an agent beside the map, or alone where there is no room for both
// - Single active surface on narrow viewports + Escape handling
// - All 4 fixture scenarios (ordinary, pending approval, done-with-open-descendant, 30-leaf wide map)
// - All views (Projects, Agents map, Timeline, All sessions), and saved settings of removed layouts
// - Selection, keyboard focus, and unsent draft preservation across simulated SSE refreshes
// - Jump to a hidden done agent, Hide done staying off, clearing the selection keeping the camera,
//   and a narrow drawer opening over a page that stays still
// - The ?message=N link from inbox notices opening a read-only message dialog

import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const DIST_FIXTURE = path.join(ROOT, "dist-fixture", "web");
const DIST_NORMAL = path.join(ROOT, "dist", "web");
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const SCREENSHOT_DIR = process.env.M1A_SCREENSHOT_DIR || "";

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

function startNormalSyntheticServer(dir) {
  assert(fs.existsSync(path.join(dir, "index.html")), `Missing normal build at ${dir}. Run npm run build first.`);
  const syntheticToken = "synthetic-m1a-normal-check";
  const syntheticSnapshot = {
    generatedAt: Date.UTC(2026, 11, 5, 16, 15, 0),
    agents: [
      {
        id: "ag-synth-main",
        key: "codex-app:synth-main",
        source: "codex-app",
        kind: "codex",
        title: "Synthetic Normal Build Main",
        status: "active",
        projects: ["/workspace/synthetic"],
        lastActivityAt: Date.UTC(2026, 11, 5, 16, 14, 0),
        role: "unassigned",
        roleNote: "",
        parentKey: null,
        parentSource: null,
        app: { id: "synth-main", model: "gpt-6.2-sol" },
      },
    ],
    health: [{ source: "registry", ok: true, error: null, count: 1 }],
    workstreams: [
      { id: "ws-synth", name: "Synthetic Classic Workstream", mainId: "ag-synth-main", threadIds: ["ag-synth-main"], coordinatorId: null },
    ],
    ideas: [],
    rootFindings: {},
    usage: [],
  };
  return new Promise((resolve) => {
    const sseClients = new Set();
    // Each GET /api/messages/:id, and whether it carried the token (the inbox notice link's dialog).
    const messageRequests = [];
    let hubRequest;
    const server = http.createServer((req, res) => {
      const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
      if (hubRequest?.(req, res, reqUrl)) return;
      const messageMatch = reqUrl.pathname.match(/^\/api\/messages\/(\d+)$/);
      if (messageMatch) {
        const authorized = req.headers.authorization === `Bearer ${syntheticToken}`;
        messageRequests.push({ id: messageMatch[1], authorized });
        res.writeHead(authorized ? 200 : 401, { "content-type": "application/json" });
        res.end(JSON.stringify(authorized
          ? {
              message: { id: Number(messageMatch[1]), fromAgentId: null, text: `Synthetic message ${messageMatch[1]}`, sentAt: Date.UTC(2026, 11, 5, 16, 0, 0), via: "web", outcome: "queued", error: null, readAt: null },
              toAgentId: "ag-synth-main",
              from: "the user",
              to: "Synthetic Normal Build Main",
            }
          : { error: "unauthorized" }));
        return;
      }
      if (reqUrl.pathname === "/api/events") {
        if (reqUrl.searchParams.get("token") !== syntheticToken) {
          res.writeHead(401);
          res.end("Unauthorized");
          return;
        }
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-store",
          connection: "keep-alive",
        });
        res.write(`data: ${JSON.stringify(syntheticSnapshot)}\n\n`);
        sseClients.add(res);
        req.on("close", () => sseClients.delete(res));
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
      resolve({
        server,
        close: () => {
          for (const res of sseClients) res.end();
          server.close();
        },
        origin: `http://127.0.0.1:${addr.port}`,
        token: syntheticToken,
        messageRequests,
        showHub(fields, handler) {
          hubRequest = handler;
          const next = { ...syntheticSnapshot, workstreams: [], agents: [], ...fields };
          for (const client of sseClients) client.write(`data: ${JSON.stringify(next)}\n\n`);
        },
      });
    });
  });
}

async function main() {
  const { server, origin } = await startStaticServer(DIST_FIXTURE);
  const normalSrv = await startNormalSyntheticServer(DIST_NORMAL);
  const tmpProfile = fs.mkdtempSync(path.join(os.tmpdir(), "am-m1a-chrome-"));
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

    cdp.on("Network.requestWillBeSent", (p) => {
      requests.push(p.request.url);
    });
    cdp.on("Runtime.exceptionThrown", (p) => {
      pageErrors.push(p.exceptionDetails?.text || JSON.stringify(p));
    });
    cdp.on("Runtime.consoleAPICalled", (p) => {
      if (p.type === "error") consoleErrors.push(p.args.map((a) => a.value ?? a.description).join(" "));
    });

    // 1. Fail-closed check (?fixture=missing)
    await setViewport(cdp, 1280, 860);
    await cdp.send("Page.navigate", { url: `${origin}/?fixture=missing` });
    await waitFor(
      () => cdp.evalJs(`document.querySelector('[role="alert"]')?.textContent?.includes("Fixture Preview Failed Closed")`),
      "fail-closed alert",
    );
    const failClosedText = await cdp.evalJs(`document.querySelector('[role="alert"]').textContent`);
    assert(failClosedText.includes('dataset "missing"'), `Unexpected fail-closed message: ${failClosedText}`);
    console.log("PASS [1/9] Fail-closed missing fixture check");

    // 2. Load default fixture and verify zero live requests
    await setViewport(cdp, 1440, 900);
    await cdp.send("Page.navigate", { url: `${origin}/?fixture=default` });
    await waitFor(() => cdp.evalJs(`Boolean(document.querySelector('.ov .ov-talk'))`), "Overview mount");
    await waitFor(() => cdp.evalJs(`document.querySelectorAll('.ov-node').length >= 3`), "Agents map nodes rendered");
    const overflow = () => cdp.evalJs(`document.documentElement.scrollWidth - window.innerWidth`);
    const openAgent = async (name) => {
      await cdp.evalJs(`__ui.jump(${JSON.stringify(name)})`);
      await waitFor(() => cdp.evalJs(`document.querySelector('.ov-idea-head h1, .ov-proposal h1')?.textContent.includes(${JSON.stringify(name)}) ?? false`), `Agent page of ${name}`);
    };

    // 3. The details of an agent stay beside the map or have the page alone, across viewports + zero horizontal overflow
    const viewportResults = [];
    await openAgent("Center-Width-Aware Inspector");
    await cdp.evalJs(`__ui.click('[role=tab]', 'Details')`);
    await waitFor(() => cdp.evalJs(`__ui.all('.ov-inspector .idea-panel').length === 1`), "Details open");
    await saveShot(cdp, "m1a-1440-overview");

    for (const [w, h] of [
      [1440, 900],
      [1120, 900],
      [900, 900],
      [840, 900],
      [540, 820],
      [360, 780],
    ]) {
      await setViewport(cdp, w, h);
      const metrics = await cdp.evalJs(`(() => {
        const map = __ui.all('.ov-map-pane')[0]?.getBoundingClientRect() ?? null;
        const talk = __ui.all('.ov-talk')[0]?.getBoundingClientRect() ?? null;
        return {
          mode: map && talk ? 'beside' : talk ? 'alone' : null,
          covered: Boolean(map && talk && map.right > talk.left + 1),
          talkWidth: talk ? Math.round(talk.width) : 0,
          overflow: document.documentElement.scrollWidth - window.innerWidth,
          panelVisible: __ui.all('.ov-inspector .idea-panel').length === 1,
        };
      })()`);
      assert(metrics.overflow <= 1, `Horizontal overflow at ${w}px: +${metrics.overflow}px`);
      assert(metrics.panelVisible, `Details vanished at ${w}px`);
      assert(!metrics.covered, `The map covers the details at ${w}px`);
      // Below 1160px there is no room for both, so the map must give way.
      assert(metrics.mode === (w >= 1160 ? "beside" : "alone"), `Unexpected layout at ${w}px: ${JSON.stringify(metrics)}`);
      if (w === 1120) await saveShot(cdp, "m1a-1120-alone");
      if (w === 360) await saveShot(cdp, "m1a-360-details");
      viewportResults.push(`${w}px: ${metrics.mode} (details=${metrics.talkWidth}px, overflow=${metrics.overflow})`);
    }
    console.log("PASS [2/9] Multi-viewport overflow & details beside or instead of the map:", viewportResults.join(" | "));

    // 4. Narrow-screen single active surface + Escape + Pending approval + 30-leaf at 360px
    await setViewport(cdp, 360, 780);
    await cdp.evalJs(`__ui.click('button', 'Show the sidebar')`);
    await waitFor(() => cdp.evalJs(`document.querySelectorAll('.ov-drawer').length === 1`), "Navigation drawer open");
    const surfaces = await cdp.evalJs(`({
      modals: document.querySelectorAll('[aria-modal=true]').length,
      pageReachable: Boolean(document.elementFromPoint(350, 400)?.closest('.ov-talk')),
    })`);
    assert(surfaces.modals === 1 && !surfaces.pageReachable, `More than one active surface with the drawer open: ${JSON.stringify(surfaces)}`);
    // Escape closes the drawer and keeps the agent that was open.
    await cdp.evalJs(`__ui.escape()`);
    await waitFor(() => cdp.evalJs(`!document.querySelector('.ov-drawer') && document.querySelector('.ov-idea-head h1')?.textContent.includes('Center-Width-Aware Inspector')`), "Escape closed the drawer only");

    // Go to the pending agent through the drawer -> closes the drawer and shows it with Accept/Reject!
    await cdp.evalJs(`__ui.click('button', 'Show the sidebar')`);
    await openAgent("Add Keyboard Focus Trap Guard");
    await waitFor(() => cdp.evalJs(`!document.querySelector('.ov-drawer')`), "Drawer closed after the pick");
    const pendingCheck = await cdp.evalJs(`({
      hasAccept: __ui.all('.ov-dock button', 'Accept').length === 1,
      hasReject: __ui.all('.ov-dock button', 'Reject').length === 1,
      overflow: document.documentElement.scrollWidth - window.innerWidth,
    })`);
    assert(pendingCheck.hasAccept && pendingCheck.hasReject, `Missing Accept/Reject controls at 360px: ${JSON.stringify(pendingCheck)}`);
    assert(pendingCheck.overflow <= 1, `Pending approval overflow at 360px: +${pendingCheck.overflow}px`);

    // Click Accept in fixture mode and verify in-memory capture
    await cdp.evalJs(`__ui.click('.ov-dock button', 'Accept')`);
    await waitFor(
      () => cdp.evalJs(`window.__AM_FIXTURE__.capturedWrites().some(w => w.path.includes('idea-pend-new/resolve'))`),
      "Accept write captured in memory",
    );

    // Verify 30-leaf wide map at 360px (open Leaf 5.6 -> zero overflow + Accept/Reject visible)
    await cdp.evalJs(`__ui.click('button', 'Show the sidebar')`);
    await openAgent("Leaf 5.6: Check case 30");
    const leafOverflow = await overflow();
    assert(leafOverflow <= 1, `30-leaf agent overflow at 360px: +${leafOverflow}px`);
    assert(await cdp.evalJs(`__ui.all('.ov-dock button', 'Accept').length === 1`), "Leaf 5.6 Accept button missing at 360px");
    await cdp.evalJs(`__ui.click('button', 'Show map')`);
    await waitFor(() => cdp.evalJs(`document.querySelectorAll('.ov-node').length >= 30`), "30-leaf map open at 360px");
    const wideOverflow = await overflow();
    assert(wideOverflow <= 1, `30-leaf map overflow at 360px: +${wideOverflow}px`);

    // Verify Escape leaves the map for the agent
    await cdp.evalJs(`__ui.escape()`);
    await waitFor(() => cdp.evalJs(`__ui.all('.ov-idea-head h1, .ov-proposal h1', 'Leaf 5.6').length === 1`), "Escape closed the map");
    console.log("PASS [3/9] Narrow-screen single-surface, pending approvals, 30-leaf map, and Escape checks");

    // 5. Done-with-open-descendant + Timeline + All sessions + saved settings of the removed layouts
    await setViewport(cdp, 1440, 900);
    await cdp.evalJs(`__ui.jump('Done Parent With Open Child')`);
    // The narrow page left the map for the list, and that choice stays.
    await cdp.evalJs(`__ui.click('button', 'Show map')`);
    await waitFor(() => cdp.evalJs(`document.querySelectorAll('.ov-node').length === 3`), "Done-descendant map shown");
    const ddCheck = await cdp.evalJs(`(() => {
      const names = [...document.querySelectorAll('.ov-node-name')].map(e => e.textContent);
      return {
        hasDoneParent: names.some(n => n.includes('Done Parent')),
        hasOpenChild: names.some(n => n.includes('Open Child')),
        hasDoneLeaf: names.some(n => n.includes('Done Leaf')),
      };
    })()`);
    assert(ddCheck.hasDoneParent && ddCheck.hasOpenChild && !ddCheck.hasDoneLeaf, `Unexpected done-descendant visibility: ${JSON.stringify(ddCheck)}`);

    // Open Timeline inside Ordinary workstream
    await cdp.evalJs(`__ui.jump('Atlas Shell Workspace')`);
    await cdp.evalJs(`__ui.click('.ov-talk button', 'More')`);
    await cdp.evalJs(`__ui.click('[role=menuitem]', 'Timeline')`);
    await waitFor(() => cdp.evalJs(`Boolean(document.querySelector('.ov-sheet .timeline'))`), "Timeline rendered");
    await cdp.evalJs(`__ui.escape()`);

    // Check All sessions and its Timeline at 360px
    await setViewport(cdp, 360, 780);
    await cdp.evalJs(`__ui.click('button', 'Show the sidebar')`);
    await waitFor(() => cdp.evalJs(`Boolean(document.querySelector('.ov-drawer'))`), "Drawer for All sessions");
    await cdp.evalJs(`__ui.click('.ov-rail button', 'All sessions')`);
    await waitFor(() => cdp.evalJs(`document.querySelectorAll('.ov-sessions .ov-table').length >= 2`), "All sessions list rendered");
    const allOverflow = await overflow();
    assert(allOverflow <= 1, `All sessions overflow at 360px: +${allOverflow}px`);
    await cdp.evalJs(`__ui.click('button', 'Show the sidebar')`);
    await waitFor(() => cdp.evalJs(`Boolean(document.querySelector('.ov-drawer'))`), "Drawer for Timeline");
    await cdp.evalJs(`__ui.click('.ov-section-side button', 'Timeline')`);
    await waitFor(() => cdp.evalJs(`Boolean(document.querySelector('.ov-timeline'))`), "Timeline section rendered");
    const timelineOverflow = await overflow();
    assert(timelineOverflow <= 1, `Timeline overflow at 360px: +${timelineOverflow}px`);

    // On a phone Escape leaves the agents map, also right after a switch from the map of notes. From the notes, and from
    // the reader in front of them, it does not lead away.
    await setViewport(cdp, 390, 844);
    await cdp.evalJs(`localStorage.clear()`);
    await cdp.send("Page.navigate", { url: `${origin}/?fixture=research` });
    await waitFor(() => cdp.evalJs(`typeof __ui === 'object' && __ui.all('button', 'Show the sidebar').length > 0`), "Research project opened");
    const openMap = async (mode) => {
      await cdp.evalJs(`__ui.click('button', 'Show the sidebar')`);
      await waitFor(() => cdp.evalJs(`__ui.all('.ov-drawer button').some((e) => e.textContent.trim() === 'Map')`), "Map in the sidebar");
      await cdp.evalJs(`__ui.all('.ov-drawer button').find((e) => e.textContent.trim() === 'Map').click()`);
      await waitFor(() => cdp.evalJs(`__ui.all('.ov-group[aria-label="Map"] button').length === 2`), "Map open on a phone");
      await switchTo(mode);
    };
    const switchTo = async (mode) => {
      await cdp.evalJs(`__ui.click('.ov-group[aria-label="Map"] button', '${mode}')`);
      await waitFor(() => cdp.evalJs(`__ui.all('.ov-group[aria-label="Map"] [aria-pressed=true]', '${mode}').length === 1`), `${mode} shown`);
    };
    const settled = () => cdp.evalJs(`new Promise((r) => setTimeout(r, 300))`);
    await openMap("Notes");
    await cdp.evalJs(`__ui.click('button', 'Records and sources')`);
    await waitFor(() => cdp.evalJs(`__ui.all('.rs-reader').length === 1`), "Reader open");
    await cdp.evalJs(`document.querySelector('.rs-reader-body').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))`);
    await waitFor(() => cdp.evalJs(`__ui.all('.rs-reader').length === 0`), "Escape closed the reader");
    await settled();
    assert(await cdp.evalJs(`__ui.all('.ov-group[aria-label="Map"] [aria-pressed=true]', 'Notes').length === 1`), "Closing the reader with Escape left the notes too");
    await switchTo("Agents");
    await cdp.evalJs(`__ui.escape()`);
    await waitFor(() => cdp.evalJs(`__ui.all('.ov-group[aria-label="Map"] button').length === 0`), "Escape left the agents map after a switch");
    await openMap("Agents");
    await cdp.evalJs(`__ui.escape()`);
    await waitFor(() => cdp.evalJs(`__ui.all('.ov-group[aria-label="Map"] button').length === 0`), "Escape left the agents map");
    await openMap("Agents");
    await switchTo("Notes");
    await cdp.evalJs(`__ui.escape()`);
    await settled();
    assert(await cdp.evalJs(`__ui.all('.ov-group[aria-label="Map"] [aria-pressed=true]', 'Notes').length === 1`), "Escape led away from the notes");

    // Settings that an earlier version saved must still open the page of today.
    await setViewport(cdp, 1280, 860);
    for (const [layout, shell] of [["previous", "atlas"], ["previous", "classic"], ["overview", "classic"]]) {
      await cdp.evalJs(`localStorage.clear(); localStorage.setItem('am-layout', JSON.stringify(${JSON.stringify(layout)})); localStorage.setItem('am-shell-mode', JSON.stringify(${JSON.stringify(shell)}))`);
      await cdp.send("Page.navigate", { url: `${origin}/?fixture=default&saved=${layout}-${shell}` });
      await waitFor(() => cdp.evalJs(`location.search.includes('saved=${layout}-${shell}') && document.querySelectorAll('.ov .ov-node').length >= 3`), `Overview with saved ${layout}/${shell}`);
      await cdp.evalJs(`__ui.click('.ov-talk button', 'More')`);
      assert(await cdp.evalJs(`__ui.all('[role=menuitem]').length > 0 && !document.body.textContent.includes('Previous layout')`), "The menu still offers a removed layout");
      assert(await cdp.evalJs(`localStorage.getItem('am-layout') === JSON.stringify(${JSON.stringify(layout)}) && localStorage.getItem('am-shell-mode') === JSON.stringify(${JSON.stringify(shell)})`), "A saved setting of a removed layout was changed");
    }
    console.log("PASS [4/9] Done-with-open-descendant, Timeline, All sessions, and saved settings of removed layouts");

    // 6. Selection, focus, and unsent draft preservation across simulated SSE snapshot refreshes
    await setViewport(cdp, 1440, 900);
    await cdp.evalJs(`__ui.jump('Atlas Shell Workspace')`);
    await openAgent("Center-Width-Aware Inspector");
    await cdp.evalJs(`__ui.click('[role=tab]', 'Details')`);
    await waitFor(() => cdp.evalJs(`Boolean(document.querySelector('.ov-inspector .idea-panel input'))`), "Details input mounted");
    await cdp.evalJs(`(() => {
      __ui.type(document.querySelector('.ov-composer textarea'), 'unsent message draft 456');
      const descInput = [...document.querySelectorAll('.ov-inspector input')].find(i => i.placeholder.includes('what this agent is for'));
      descInput.focus();
      __ui.type(descInput, 'unsent inspector draft 123');
    })()`);

    // Trigger simulated live SSE snapshot refresh
    await cdp.evalJs(`window.__AM_FIXTURE__.pushRefresh((snap) => {
      const w = snap.agents.find(a => a.id === 'ag-ord-worker-1');
      if (w) w.lastActivityAt = Date.now();
    })`);
    await new Promise((r) => setTimeout(r, 150));

    const preserved = await cdp.evalJs(`(() => {
      const panel = document.querySelector('.ov-inspector .idea-panel');
      const descInput = panel ? [...panel.querySelectorAll('input')].find(i => i.placeholder.includes('what this agent is for')) : null;
      return {
        panelOpen: Boolean(panel),
        agent: document.querySelector('.ov-idea-head h1')?.textContent ?? null,
        descValue: descInput?.value ?? null,
        focusPreserved: document.activeElement === descInput,
        messageValue: document.querySelector('.ov-composer textarea')?.value ?? null,
      };
    })()`);
    assert(preserved.panelOpen && preserved.agent?.includes("Center-Width-Aware Inspector"), `Details closed during snapshot refresh: ${preserved.agent}`);
    assert(preserved.descValue === "unsent inspector draft 123", `Inspector draft lost: ${preserved.descValue}`);
    assert(preserved.focusPreserved, "Keyboard focus lost during snapshot refresh");
    assert(preserved.messageValue === "unsent message draft 456", `Message draft lost: ${preserved.messageValue}`);
    console.log("PASS [5/9] Selection, focus, and unsent drafts preserved across live refresh");

    // 7. A jump to a hidden done agent, Hide done, leaving an agent, and the drawer right after a pick
    await cdp.evalJs(`__ui.jump('Done Parent With Open Child')`);
    await openAgent("Archived Scratch Experiment");
    const doneLeafShown = `[...document.querySelectorAll('.ov-node-name')].some(e => e.textContent.includes('Done Leaf'))`;
    await waitFor(() => cdp.evalJs(doneLeafShown), "Jump to a hidden done agent reveals it on the map");
    assert(await cdp.evalJs(`localStorage.getItem('am-ideas-show-done') === 'true'`), "Show done not turned on for a jump to a hidden done agent");
    await cdp.evalJs(`__ui.click('.ov-map-pane button[aria-pressed="true"]', 'Show done')`);
    await waitFor(() => cdp.evalJs(`!${doneLeafShown}`), "Hide done hides the open done agent on the map");
    // Its chat is a page of its own here, not a panel on the map, so it stays.
    await new Promise((r) => setTimeout(r, 500));
    const hideDone = await cdp.evalJs(`({
      stored: localStorage.getItem('am-ideas-show-done'),
      doneLeafShown: ${doneLeafShown},
      agentOpen: Boolean(document.querySelector('.ov-idea-head, .ov-proposal')),
      pressed: __ui.all('.ov-map-pane button[aria-pressed]', 'done')[0]?.getAttribute('aria-pressed'),
    })`);
    assert(hideDone.agentOpen, "Hide done closed the chat of the open agent");
    assert(hideDone.stored === "false" && !hideDone.doneLeafShown && hideDone.pressed === "false", `Hide done turned itself back on: ${JSON.stringify(hideDone)}`);

    await cdp.evalJs(`__ui.jump('Leaf 1.2: Check case 2')`);
    await waitFor(() => cdp.evalJs(`document.querySelector('.ov-idea-head h1, .ov-proposal h1')?.textContent.includes('Leaf 1.2')`), "Wide-map agent open");
    await cdp.evalJs(`__ui.click('.ov-talk .ov-bar button', 'Main')`);
    await waitFor(() => cdp.evalJs(`!document.querySelector('.ov-idea-head, .ov-proposal')`), "Left the wide-map agent");
    await new Promise((r) => setTimeout(r, 800));
    // Main is selected now. Move the map away from it, then open Activity, which selects nothing.
    const mapTransform = `document.querySelector('.ov-map-pane .react-flow__viewport')?.style.transform`;
    const restTransform = await cdp.evalJs(mapTransform);
    const pane = await cdp.evalJs(`(() => { const r = document.querySelector('.ov-map-pane .react-flow').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseWheel", ...pane, deltaX: 0, deltaY: 260 });
    await waitFor(async () => (await cdp.evalJs(mapTransform)) !== restTransform, "The map moved with the wheel");
    await new Promise((r) => setTimeout(r, 500));
    const openTransform = await cdp.evalJs(mapTransform);
    await cdp.evalJs(`__ui.click('.ov-talk .ov-bar button', 'Activity')`);
    await waitFor(() => cdp.evalJs(`!document.querySelector('.ov-node.selected')`), "Activity selects no agent");
    await new Promise((r) => setTimeout(r, 800));
    const closedTransform = await cdp.evalJs(mapTransform);
    assert(openTransform && openTransform === closedTransform, `Clearing the selection moved the map camera: ${openTransform} -> ${closedTransform}`);

    // Narrow: opening the drawer right after a pick must not move the page under it.
    await setViewport(cdp, 820, 900);
    const staleScroll = await cdp.evalJs(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const frame = () => new Promise((r) => requestAnimationFrame(r));
      window.scrollTo(0, 0);
      __ui.click('button', 'Show the sidebar');
      await sleep(300);
      __ui.click('.ov-drawer .ov-row', 'Leaf 1.2: Check case 2');
      await frame();
      const orig = window.scrollTo;
      let calls = 0;
      window.scrollTo = (...args) => { calls += 1; return orig.apply(window, args); };
      __ui.click('button', 'Show the sidebar');
      await sleep(800);
      window.scrollTo = orig;
      const result = { calls, top: window.scrollY, modals: document.querySelectorAll('[aria-modal=true]').length };
      __ui.escape();
      return result;
    })()`);
    assert(staleScroll.calls === 0 && staleScroll.top === 0 && staleScroll.modals === 1, `The page moved under the drawer at 820px: ${JSON.stringify(staleScroll)}`);
    console.log("PASS [6/9] Jump reveals a hidden done agent, Hide done stays off, clearing the selection keeps the camera, the drawer opens over a still page");

    // 8. ?message=N (the link in an inbox notice) opens a read-only message dialog
    await setViewport(cdp, 1440, 900);
    await cdp.send("Page.navigate", { url: `${origin}/?message=101` });
    await waitFor(() => cdp.evalJs(`Boolean(document.querySelector('.inbox-message .inbox-message-text'))`), "Inbox message dialog loaded");
    const dialog = await cdp.evalJs(`document.querySelector('.inbox-message').innerText`);
    for (const part of ["Inbox message #101", "Atlas Shell Main Chat", "Responsive Inspector Design", "Waiting for the recipient", "Fixture queued message #1"]) {
      assert(dialog.includes(part), `Inbox message dialog lacks "${part}": ${dialog}`);
    }
    await cdp.evalJs(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    await waitFor(() => cdp.evalJs(`!document.querySelector('.inbox-message') && !new URLSearchParams(location.search).has('message')`), "Escape closed the dialog and cleared ?message");
    await cdp.send("Page.navigate", { url: `${origin}/?message=9999` });
    await waitFor(() => cdp.evalJs(`document.querySelector('.inbox-message-error')?.textContent?.includes('no message has that number') ?? false`), "Unknown message number shows an error");
    await cdp.evalJs(`document.querySelector('.inbox-message-backdrop').click()`);
    await waitFor(() => cdp.evalJs(`!document.querySelector('.inbox-message')`), "Backdrop click closed the dialog");
    await setViewport(cdp, 360, 780);
    await cdp.send("Page.navigate", { url: `${origin}/?message=102` });
    await waitFor(() => cdp.evalJs(`Boolean(document.querySelector('.inbox-message .inbox-message-text'))`), "Inbox message dialog loaded at 360px");
    const narrowDialog = await cdp.evalJs(`(() => { const r = document.querySelector('.inbox-message').getBoundingClientRect(); return { left: r.left, right: r.right, overflow: document.documentElement.scrollWidth - window.innerWidth }; })()`);
    assert(narrowDialog.left >= 0 && narrowDialog.right <= 360 && narrowDialog.overflow <= 1, `Inbox message dialog overflows at 360px: ${JSON.stringify(narrowDialog)}`);
    console.log("PASS [7/9] Inbox notice link opens the message dialog (content, Escape, unknown number, backdrop, 360px)");

    // 9. Strict zero live side effects check
    const liveLeaks = requests.filter((u) => {
      if (u.startsWith("data:") || u.startsWith("blob:")) return false;
      const parsed = new URL(u);
      return parsed.origin !== origin || parsed.pathname.startsWith("/api") || parsed.port === "7777";
    });
    assert(liveLeaks.length === 0, `Live network leaks detected: ${JSON.stringify(liveLeaks)}`);
    assert(pageErrors.length === 0, `Uncaught page errors: ${JSON.stringify(pageErrors)}`);
    assert(consoleErrors.length === 0, `Console errors: ${JSON.stringify(consoleErrors)}`);
    console.log(`PASS [8/10] Zero live side effects (${requests.length} static fixture requests only, 0 /api calls, 0 errors)`);

    // 8b. Status marks in fixture mode:
    // - Marks have no numbers and every mark says what it means
    // - All sessions in the rail has no badge
    // - Mark as read on All sessions takes the new reply off a chat
    await setViewport(cdp, 1280, 860);
    await cdp.send("Page.navigate", { url: `${origin}/?fixture=ordinary` });
    const marks = `.ov-rail .ov-glyph, .ov-streams .ov-glyph, .ov-map-pane .ov-glyph`;
    await waitFor(() => cdp.evalJs(`document.querySelectorAll('${marks}').length > 0`), "Fixture status marks rendered");
    const markCheck = await cdp.evalJs(`(() => {
      const all = [...document.querySelectorAll('${marks}')];
      return {
        count: all.length,
        numbers: all.filter((m) => /\\d/.test(m.textContent || '')).length,
        missingTooltip: all.filter((m) => !(m.querySelector('title')?.textContent || '').trim()).length,
        sessionsBadges: document.querySelectorAll('.ov-rail-btn.is-sessions .ov-glyph, .ov-rail-btn.is-sessions .ov-count').length,
        oldUnreadOrStar: [...document.querySelectorAll('.ov-rail *, .ov-streams *')].filter((e) => /[●★]/.test(e.textContent || '')).length,
      };
    })()`);
    assert(markCheck.count > 0, `Expected status marks in ordinary fixture: ${JSON.stringify(markCheck)}`);
    assert(markCheck.numbers === 0, `Status marks must not contain numbers: ${JSON.stringify(markCheck)}`);
    assert(markCheck.missingTooltip === 0, `Every status mark must have a tooltip: ${JSON.stringify(markCheck)}`);
    assert(markCheck.sessionsBadges === 0, `All sessions must have no badge: ${JSON.stringify(markCheck)}`);
    assert(markCheck.oldUnreadOrStar === 0, `Old unread/star badges must stay removed: ${JSON.stringify(markCheck)}`);

    await cdp.evalJs(`__ui.click('.ov-rail button', 'All sessions')`);
    const row = `.ov-table tr:has(.ov-glyph.is-reply)`;
    await waitFor(() => cdp.evalJs(`document.querySelectorAll('${row}').length > 0`), "New reply visible on All sessions");
    const session = await cdp.evalJs(`document.querySelector('${row}').dataset.session`);
    await cdp.evalJs(`__ui.click('${row} button', 'Details of')`);
    await waitFor(() => cdp.evalJs(`__ui.all('.ov-reader button', 'Mark as read').length === 1`), "Mark as read offered");
    await cdp.evalJs(`__ui.click('.ov-reader button', 'Mark as read')`);
    await waitFor(
      () => cdp.evalJs(`document.querySelectorAll('.ov-table tr[data-session="${session}"]').length === 1 && document.querySelectorAll('${row}').length === 0`),
      "Mark as read took the new reply off the chat, which stays in the list",
    );
    console.log("PASS [9/10] Status marks: no numbers, tooltips present, All sessions has no badge, Mark as read takes the new reply off a chat");

    // 10. Normal dist/web build: the live page opens, also with the settings of a removed layout.
    const normalRequests = [];
    cdp.on("Network.requestWillBeSent", (p) => {
      normalRequests.push(p.request.url);
    });
    await setViewport(cdp, 1280, 860);
    await cdp.send("Page.navigate", { url: `${normalSrv.origin}/` });
    await waitFor(() => cdp.evalJs(`document.querySelector('.conn')?.textContent === 'no token' && document.body.textContent.includes('Open the link that the server printed at startup')`), "Normal build without a token says how to get one");
    await cdp.evalJs(`localStorage.setItem('am-shell-mode', JSON.stringify('classic')); localStorage.setItem('am-layout', JSON.stringify('previous'))`);
    await cdp.send("Page.navigate", { url: `${normalSrv.origin}/?token=${normalSrv.token}` });
    await waitFor(
      () => cdp.evalJs(`document.querySelectorAll('.ov').length === 1 && document.body.textContent.includes('Synthetic Classic Workstream')`),
      "Normal build rendered the synthetic workstream in the overview",
    );
    // The banner stands there while the connection is lost.
    assert(await cdp.evalJs(`!document.querySelector('.ov-banner')`), "Expected synthetic SSE live state");
    // Live mode: the dialog must wait for the token. React runs its fetch effect before the effect
    // that sets the token, so an ungated dialog sends its first request without one.
    await cdp.send("Page.navigate", { url: `${normalSrv.origin}/?token=${normalSrv.token}&message=7` });
    await waitFor(() => cdp.evalJs(`document.querySelector('.inbox-message-text')?.textContent === 'Synthetic message 7'`), "Live inbox message dialog loaded");
    assert(
      normalSrv.messageRequests.length >= 1 && normalSrv.messageRequests.every((r) => r.authorized),
      `Inbox message dialog fetched without the token: ${JSON.stringify(normalSrv.messageRequests)}`,
    );
    await cdp.evalJs("document.querySelector('.inbox-message-head button').click()");
    await waitFor(() => cdp.evalJs("!document.querySelector('.inbox-message')"), "Closed the inbox dialog");
    const { verifyHubMail } = await import("./verify-hub-mail-browser.mjs");
    await verifyHubMail(normalSrv, cdp, waitFor, assert);
    const { verifyHubMap } = await import("./verify-hub-map-browser.mjs");
    await verifyHubMap(normalSrv, cdp, waitFor, assert, setViewport, saveShot);
    const { verifyQuietMenus } = await import("./verify-quiet-menus-browser.mjs");
    await verifyQuietMenus(normalSrv, cdp, waitFor, assert, setViewport, saveShot);
    const { verifySessions } = await import("./verify-sessions-browser.mjs");
    await verifySessions(normalSrv, cdp, waitFor, assert, setViewport, saveShot);
    const normalLeaks = normalRequests.filter((u) => {
      if (u.startsWith("data:") || u.startsWith("blob:")) return false;
      const parsed = new URL(u);
      return parsed.origin !== normalSrv.origin || parsed.port === "7777";
    });
    assert(normalLeaks.length === 0, `Normal-build regression leaked requests outside synthetic server: ${JSON.stringify(normalLeaks)}`);
    assert(pageErrors.length === 0, `Uncaught page errors after normal build check: ${JSON.stringify(pageErrors)}`);
    assert(consoleErrors.length === 0, `Console errors after normal build check: ${JSON.stringify(consoleErrors)}`);
    console.log("PASS [10/10] Normal dist/web build opens the overview (settings of removed layouts ignored, synthetic SSE verified, message dialog waits for the token)");
  } finally {
    proc.kill("SIGTERM");
    await new Promise((r) => {
      const t = setTimeout(r, 1500);
      proc.once("exit", () => { clearTimeout(t); r(); });
    });
    server.close();
    normalSrv.close();
    try {
      fs.rmSync(tmpProfile, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup of temp Chrome profile.
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
