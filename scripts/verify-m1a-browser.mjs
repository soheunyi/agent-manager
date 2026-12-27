#!/usr/bin/env node
// Automated headless Chrome verification for M1a fixture-only preview.
// Serves ONLY dist-fixture/web on an ephemeral loopback port with NO /api route and asserts:
// - Fail-closed behavior on missing fixture dataset
// - Zero live network requests (no /api/*, no port 7777) and zero page/console errors
// - 360px / 540px / 840px / 900px / 1120px / 1440px responsive layout & zero horizontal overflow
// - Center-width-aware inspector modes (sheet / overlay / docked / docked-wide)
// - Single active detail surface on narrow viewports + Escape handling
// - All 4 fixture scenarios (ordinary, pending approval, done-with-open-descendant, 30-leaf wide map)
// - All views (Workstreams, IdeaMap, Timeline, All sessions, Usage, Classic fallback)
// - Selection, keyboard focus, and unsent draft preservation across simulated SSE refreshes
// - Rail pick of a hidden done idea, Hide done staying off, inspector close keeping the camera,
//   and a narrow drawer reopen cancelling the pending page scroll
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
    // These checks cover the previous layout; the app now opens on the overview.
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
      source: 'try { localStorage.setItem("am-layout", JSON.stringify("previous")); } catch {}',
    });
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
    await waitFor(() => cdp.evalJs(`Boolean(document.querySelector('.page.shell-atlas'))`), "Atlas shell mount");
    await waitFor(() => cdp.evalJs(`document.querySelectorAll('.idea-node').length >= 3`), "IdeaMap nodes rendered");

    // 3. Verify center-width-aware inspector modes across viewports + zero horizontal overflow
    const viewportResults = [];
    // Open idea-ord-inspector first via left rail
    await cdp.evalJs(`(() => {
      const btn = [...document.querySelectorAll('.atlas-rail-idea-btn')].find(b => b.textContent.includes('Center-Width-Aware Inspector'));
      if (!btn) throw new Error('Inspector idea rail button not found');
      btn.click();
    })()`);
    await waitFor(() => cdp.evalJs(`Boolean(document.querySelector('.idea-panel'))`), "IdeaPanel open");
    await saveShot(cdp, "m1a-1440-atlas");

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
        const layout = document.querySelector('#ws-card-ws-ordinary .idea-layout');
        const mode = layout?.getAttribute('data-inspector-mode') || null;
        const layoutWidth = layout ? Math.round(layout.getBoundingClientRect().width) : 0;
        const overflow = document.documentElement.scrollWidth - window.innerWidth;
        const panelVisible = Boolean(document.querySelector('#ws-card-ws-ordinary .idea-panel'));
        return { mode, layoutWidth, overflow, panelVisible };
      })()`);
      assert(metrics.overflow <= 1, `Horizontal overflow at ${w}px: +${metrics.overflow}px`);
      assert(metrics.panelVisible, `Inspector vanished at ${w}px`);
      if (w === 1120) await saveShot(cdp, "m1a-1120-overlay");
      if (w === 360) {
        assert(metrics.mode === "sheet", `Expected sheet at 360px, got ${metrics.mode}`);
        await saveShot(cdp, "m1a-360-sheet");
      }
      if (w === 1120 || w === 900) {
        // With both rails open at 900-1120px, center width is <780px, so inspector MUST overlay (not dock!).
        assert(
          metrics.layoutWidth < 780 ? metrics.mode === "overlay" || metrics.mode === "sheet" : true,
          `Center width ${metrics.layoutWidth}px at ${w}px should not dock inspector (got ${metrics.mode})`,
        );
      }
      viewportResults.push(`${w}px: mode=${metrics.mode} (center=${metrics.layoutWidth}px, overflow=${metrics.overflow})`);
    }
    console.log("PASS [2/9] Multi-viewport overflow & center-width inspector:", viewportResults.join(" | "));

    // 4. Narrow-screen single active detail surface + Escape + Pending approval + 30-leaf at 360px
    await setViewport(cdp, 360, 780);
    // Clicking Menu drawer at 360px must close the open inspector so only ONE detail surface is active.
    await cdp.evalJs(`document.querySelector('button[aria-label="Open navigation"]').click()`);
    await waitFor(() => cdp.evalJs(`Boolean(document.querySelector('.atlas-drawer.drawer-nav'))`), "Mobile nav drawer open");
    const inspectorClosedWhenNavOpen = await cdp.evalJs(`document.querySelectorAll('.idea-panel').length === 0`);
    assert(inspectorClosedWhenNavOpen, "Inspector stayed open when mobile nav drawer opened (violates 1-surface rule)");

    // Select pending approval idea from nav drawer -> closes nav drawer and opens inspector with Accept/Reject!
    await cdp.evalJs(`(() => {
      const btn = [...document.querySelectorAll('.atlas-drawer .atlas-rail-idea-btn')].find(b => b.textContent.includes('Add Keyboard Focus Trap Guard'));
      if (!btn) throw new Error('Pending idea button not found in mobile nav drawer');
      btn.click();
    })()`);
    await waitFor(
      () => cdp.evalJs(`document.querySelectorAll('.atlas-drawer').length === 0 && Boolean(document.querySelector('#ws-card-ws-pending .idea-panel'))`),
      "Pending inspector opened & mobile nav closed",
    );
    const pendingCheck = await cdp.evalJs(`(() => {
      const panel = document.querySelector('#ws-card-ws-pending .idea-panel');
      const acceptBtn = [...panel.querySelectorAll('button')].find(b => b.textContent.trim() === 'Accept');
      const rejectBtn = [...panel.querySelectorAll('button')].find(b => b.textContent.trim() === 'Reject');
      const overflow = document.documentElement.scrollWidth - window.innerWidth;
      return { hasAccept: Boolean(acceptBtn), hasReject: Boolean(rejectBtn), overflow };
    })()`);
    assert(pendingCheck.hasAccept && pendingCheck.hasReject, "Missing Accept/Reject controls at 360px");
    assert(pendingCheck.overflow <= 1, `Pending approval overflow at 360px: +${pendingCheck.overflow}px`);

    // Click Accept in fixture mode and verify in-memory capture
    await cdp.evalJs(`(() => {
      const panel = document.querySelector('#ws-card-ws-pending .idea-panel');
      const acceptBtn = [...panel.querySelectorAll('button')].find(b => b.textContent.trim() === 'Accept');
      acceptBtn.click();
    })()`);
    await waitFor(
      () => cdp.evalJs(`window.__AM_FIXTURE__.capturedWrites().some(w => w.path.includes('idea-pend-new/resolve'))`),
      "Accept write captured in memory",
    );

    // Verify 30-leaf wide map at 360px (open Leaf 5.6 via nav drawer -> zero overflow + Accept/Reject visible)
    await cdp.evalJs(`document.querySelector('button[aria-label="Open navigation"]').click()`);
    await waitFor(() => cdp.evalJs(`Boolean(document.querySelector('.atlas-drawer.drawer-nav'))`), "Mobile nav reopened");
    await cdp.evalJs(`(() => {
      const btn = [...document.querySelectorAll('.atlas-drawer .atlas-rail-idea-btn')].find(b => b.textContent.includes('Leaf 5.6: Check case 30'));
      if (!btn) throw new Error('Leaf 5.6 not found in mobile nav');
      btn.click();
    })()`);
    await waitFor(
      () => cdp.evalJs(`Boolean(document.querySelector('#ws-card-ws-wide-30 .idea-panel'))`),
      "30-leaf inspector open at 360px",
    );
    const wideCheck = await cdp.evalJs(`({
      nodeCount: document.querySelectorAll('#ws-card-ws-wide-30 .idea-node').length,
      overflow: document.documentElement.scrollWidth - window.innerWidth,
      hasAccept: [...document.querySelectorAll('#ws-card-ws-wide-30 .idea-panel button')].some(b => b.textContent.trim() === 'Accept')
    })`);
    assert(wideCheck.nodeCount >= 30, `Expected >=30 nodes in wide map, saw ${wideCheck.nodeCount}`);
    assert(wideCheck.overflow <= 1, `30-leaf overflow at 360px: +${wideCheck.overflow}px`);
    assert(wideCheck.hasAccept, "Leaf 5.6 Accept button missing at 360px");

    // Verify Escape closes inspector
    await cdp.evalJs(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    await waitFor(() => cdp.evalJs(`document.querySelectorAll('.idea-panel').length === 0`), "Escape closed inspector");
    console.log("PASS [3/9] Narrow-screen single-surface, pending approvals, 30-leaf map, and Escape checks");

    // 5. Done-with-open-descendant + Timeline + All sessions + Classic fallback
    await setViewport(cdp, 1440, 900);
    await cdp.evalJs(`(() => {
      const btn = [...document.querySelectorAll('.atlas-rail-ws-btn')].find(b => b.textContent.includes('Done Parent With Open Child'));
      btn.click();
    })()`);
    await waitFor(() => cdp.evalJs(`document.querySelectorAll('#ws-card-ws-done-desc .idea-node').length >= 3`), "Done-descendant map expanded");
    const ddCheck = await cdp.evalJs(`(() => {
      const names = [...document.querySelectorAll('#ws-card-ws-done-desc .idea-name')].map(e => e.textContent);
      return {
        hasDoneParent: names.some(n => n.includes('Done Parent')),
        hasOpenChild: names.some(n => n.includes('Open Child')),
        hasDoneLeaf: names.some(n => n.includes('Done Leaf')),
      };
    })()`);
    assert(ddCheck.hasDoneParent && ddCheck.hasOpenChild && !ddCheck.hasDoneLeaf, `Unexpected done-descendant visibility: ${JSON.stringify(ddCheck)}`);

    // Open Timeline inside Ordinary workstream
    await cdp.evalJs(`(() => {
      const card = document.querySelector('#ws-card-ws-ordinary');
      const tlBtn = [...card.querySelectorAll('button')].find(b => b.textContent.trim() === 'Timeline');
      tlBtn.click();
    })()`);
    await waitFor(
      () => cdp.evalJs(`Boolean(document.querySelector('#ws-card-ws-ordinary .timeline'))`),
      "Timeline rendered",
    );

    // Check All sessions (List & Timeline) at 360px and Classic fallback
    await setViewport(cdp, 360, 780);
    await cdp.evalJs(`document.querySelector('button[aria-label="Open navigation"]').click()`);
    await waitFor(() => cdp.evalJs(`Boolean(document.querySelector('.atlas-drawer.drawer-nav'))`), "Mobile nav for All sessions");
    await cdp.evalJs(`[...document.querySelectorAll('.atlas-drawer .atlas-nav-btn')].find(b => b.textContent.includes('All sessions')).click()`);
    await waitFor(() => cdp.evalJs(`document.querySelectorAll('.project').length >= 2`), "All sessions list rendered");
    const allOverflow = await cdp.evalJs(`document.documentElement.scrollWidth - window.innerWidth`);
    assert(allOverflow <= 1, `All sessions overflow at 360px: +${allOverflow}px`);

    // Classic fallback toggle
    await setViewport(cdp, 1280, 860);
    await cdp.evalJs(`document.querySelector('.shell-toggle-btn').click()`);
    await waitFor(() => cdp.evalJs(`document.querySelector('.page')?.getAttribute('data-shell-mode') === 'classic'`), "Classic full-width fallback active");
    await cdp.evalJs(`document.querySelector('.shell-toggle-btn').click()`);
    await waitFor(() => cdp.evalJs(`document.querySelector('.page')?.getAttribute('data-shell-mode') === 'atlas'`), "Atlas 3-column restored");
    console.log("PASS [4/9] Done-with-open-descendant, Timeline, All sessions, and Classic fallback");

    // 6. Selection, focus, and unsent draft preservation across simulated SSE snapshot refreshes
    await setViewport(cdp, 1440, 900);
    await cdp.evalJs(`(() => {
      const wsBtn = [...document.querySelectorAll('.atlas-rail-ws-btn')].find(b => b.textContent.includes('Atlas Shell Workspace'));
      if (wsBtn) wsBtn.click();
    })()`);
    await waitFor(
      () => cdp.evalJs(`[...document.querySelectorAll('.atlas-rail-idea-btn')].some(b => b.textContent.includes('Center-Width-Aware Inspector'))`),
      "Ordinary workstream ideas visible in rail",
    );
    await cdp.evalJs(`(() => {
      const btn = [...document.querySelectorAll('.atlas-rail-idea-btn')].find(b => b.textContent.includes('Center-Width-Aware Inspector'));
      btn.click();
    })()`);
    await waitFor(() => cdp.evalJs(`Boolean(document.querySelector('#ws-card-ws-ordinary .idea-panel input'))`), "Inspector input mounted");
    await cdp.evalJs(`(() => {
      const setNative = (el, val) => {
        const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, val);
        el.dispatchEvent(new Event('input', { bubbles: true }));
      };
      const routerDraft = document.querySelector('#atlas-router-draft');
      setNative(routerDraft, 'unsent router draft 456');
      const panel = document.querySelector('#ws-card-ws-ordinary .idea-panel');
      const descInput = [...panel.querySelectorAll('input')].find(i => i.placeholder.includes('what this idea is about'));
      descInput.focus();
      setNative(descInput, 'unsent inspector draft 123');
    })()`);

    // Trigger simulated live SSE snapshot refresh
    await cdp.evalJs(`window.__AM_FIXTURE__.pushRefresh((snap) => {
      const w = snap.agents.find(a => a.id === 'ag-ord-worker-1');
      if (w) w.lastActivityAt = Date.now();
    })`);
    await new Promise((r) => setTimeout(r, 150));

    const preserved = await cdp.evalJs(`(() => {
      const panel = document.querySelector('#ws-card-ws-ordinary .idea-panel');
      const descInput = panel ? [...panel.querySelectorAll('input')].find(i => i.placeholder.includes('what this idea is about')) : null;
      const routerDraft = document.querySelector('#atlas-router-draft');
      return {
        panelOpen: Boolean(panel),
        descValue: descInput?.value ?? null,
        focusPreserved: document.activeElement === descInput,
        routerValue: routerDraft?.value ?? null,
      };
    })()`);
    assert(preserved.panelOpen, "Inspector closed during snapshot refresh");
    assert(preserved.descValue === "unsent inspector draft 123", `Inspector draft lost: ${preserved.descValue}`);
    assert(preserved.focusPreserved, "Keyboard focus lost during snapshot refresh");
    assert(preserved.routerValue === "unsent router draft 456", `Router draft lost: ${preserved.routerValue}`);
    console.log("PASS [5/9] Selection, focus, and unsent drafts preserved across live refresh");

    // 7. Rail picks of a hidden done idea, Hide done, inspector close, and a superseded narrow scroll
    await setViewport(cdp, 1440, 900);
    await cdp.evalJs(`[...document.querySelectorAll('.atlas-rail-ws-btn')].find(b => b.textContent.includes('Done Parent With Open Child')).click()`);
    await waitFor(
      () => cdp.evalJs(`[...document.querySelectorAll('.atlas-rail-idea-btn')].some(b => b.textContent.includes('Archived Scratch Experiment'))`),
      "Done leaf listed in rail",
    );
    await cdp.evalJs(`[...document.querySelectorAll('.atlas-rail-idea-btn')].find(b => b.textContent.includes('Archived Scratch Experiment')).click()`);
    await waitFor(
      () => cdp.evalJs(`Boolean(document.querySelector('#ws-card-ws-done-desc .idea-panel')) && [...document.querySelectorAll('#ws-card-ws-done-desc .idea-name')].some(e => e.textContent.includes('Done Leaf'))`),
      "Rail pick of a hidden done idea reveals it and opens its panel",
    );
    assert(await cdp.evalJs(`localStorage.getItem('am-ideas-show-done') === 'true'`), "Show done not turned on for a rail pick of a hidden done idea");
    await cdp.evalJs(`document.querySelector('#ws-card-ws-done-desc button.link[aria-pressed="true"]').click()`);
    await waitFor(
      () => cdp.evalJs(`!document.querySelector('#ws-card-ws-done-desc .idea-panel') && ![...document.querySelectorAll('#ws-card-ws-done-desc .idea-name')].some(e => e.textContent.includes('Done Leaf'))`),
      "Hide done hides the selected done idea and closes its panel",
    );
    await new Promise((r) => setTimeout(r, 500));
    const hideDone = await cdp.evalJs(`({
      stored: localStorage.getItem('am-ideas-show-done'),
      doneLeafShown: [...document.querySelectorAll('#ws-card-ws-done-desc .idea-name')].some(e => e.textContent.includes('Done Leaf')),
      pressed: document.querySelector('#ws-card-ws-done-desc button.link[aria-pressed]')?.getAttribute('aria-pressed'),
    })`);
    assert(hideDone.stored === "false" && !hideDone.doneLeafShown && hideDone.pressed === "false", `Hide done turned itself back on: ${JSON.stringify(hideDone)}`);

    const mapTransform = `document.querySelector('#ws-card-ws-wide-30 .react-flow__viewport')?.style.transform`;
    await cdp.evalJs(`[...document.querySelectorAll('.atlas-rail-idea-btn')].find(b => b.textContent.includes('Leaf 1.2: Check case 2')).click()`);
    await waitFor(() => cdp.evalJs(`Boolean(document.querySelector('#ws-card-ws-wide-30 .idea-panel'))`), "Wide-map inspector open from rail");
    await new Promise((r) => setTimeout(r, 800));
    const openTransform = await cdp.evalJs(mapTransform);
    await cdp.evalJs(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    await waitFor(() => cdp.evalJs(`!document.querySelector('#ws-card-ws-wide-30 .idea-panel')`), "Escape closed wide-map inspector");
    await new Promise((r) => setTimeout(r, 800));
    const closedTransform = await cdp.evalJs(mapTransform);
    assert(openTransform && openTransform === closedTransform, `Closing the inspector moved the map camera: ${openTransform} -> ${closedTransform}`);

    // Narrow: reopening a drawer right after a drawer pick clears the selection, so the pick's
    // pending page scroll must not run.
    await setViewport(cdp, 820, 900);
    const staleScroll = await cdp.evalJs(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const frame = () => new Promise((r) => requestAnimationFrame(r));
      const results = {};
      for (const reopen of ['Open navigation', 'Open activity panel']) {
        window.scrollTo(0, 0);
        document.querySelector('button[aria-label="Open navigation"]').click();
        await sleep(300);
        [...document.querySelectorAll('.atlas-drawer .atlas-rail-idea-btn')].find(b => b.textContent.includes('Leaf 1.2: Check case 2')).click();
        await frame();
        const orig = window.scrollTo;
        let calls = 0;
        window.scrollTo = (...args) => { calls += 1; return orig.apply(window, args); };
        document.querySelector('button[aria-label="' + reopen + '"]').click();
        await sleep(800);
        window.scrollTo = orig;
        results[reopen] = { calls, panelOpen: Boolean(document.querySelector('.idea-panel')) };
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        await sleep(200);
      }
      return results;
    })()`);
    for (const [reopen, r] of Object.entries(staleScroll)) {
      assert(r.calls === 0 && !r.panelOpen, `Stale idea scroll ran after "${reopen}" at 820px: ${JSON.stringify(r)}`);
    }
    console.log("PASS [6/9] Rail pick reveals a hidden done idea, Hide done stays off, inspector close keeps the camera, drawer reopen cancels the pending scroll");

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

    // 8b. PR 1 status dots in fixture mode:
    // - Rail dots have no numbers and every dot has a tooltip
    // - Search & Triage rail item has no badge
    // - Mark read on Search & Triage makes green -> grey
    await setViewport(cdp, 1280, 860);
    await cdp.send("Page.navigate", { url: `${origin}/?fixture=ordinary` });
    await waitFor(() => cdp.evalJs(`document.querySelectorAll('.atlas-rail .dot').length > 0`), "Fixture rail status dots rendered");
    const railDotCheck = await cdp.evalJs(`(() => {
      const dots = [...document.querySelectorAll('.atlas-rail .dot')];
      const dotTexts = dots.map((d) => (d.textContent || '').trim()).filter(Boolean);
      const missingTooltip = dots.filter((d) => !(d.getAttribute('title') || '').trim()).length;
      const navBtns = [...document.querySelectorAll('.atlas-nav-btn')];
      const searchBtn = navBtns.find((b) => (b.textContent || '').includes('Search & Triage'));
      const searchBadges = searchBtn ? searchBtn.querySelectorAll('.atlas-badge, .atlas-nav-count').length : -1;
      const oldUnreadOrStar = [...document.querySelectorAll('.atlas-rail .atlas-badge')].filter((b) => {
        const t = (b.textContent || '').trim();
        return t.startsWith('●') || t.includes('★') || t === 'active';
      }).length;
      return { dotCount: dots.length, dotTexts, missingTooltip, searchBadges, oldUnreadOrStar };
    })()`);
    assert(railDotCheck.dotCount > 0, `Expected rail dots in ordinary fixture: ${JSON.stringify(railDotCheck)}`);
    assert(railDotCheck.dotTexts.length === 0, `Rail dots must not contain numbers: ${JSON.stringify(railDotCheck)}`);
    assert(railDotCheck.missingTooltip === 0, `Every rail dot must have a tooltip: ${JSON.stringify(railDotCheck)}`);
    assert(railDotCheck.searchBadges === 0, `Search & Triage rail item must have no badge: ${JSON.stringify(railDotCheck)}`);
    assert(railDotCheck.oldUnreadOrStar === 0, `Old unread/star/active badges must be removed from rail: ${JSON.stringify(railDotCheck)}`);

    // Switch to Search & Triage and verify Mark read turns green -> grey
    await cdp.evalJs(`[...document.querySelectorAll('.atlas-nav-btn')].find((b) => (b.textContent || '').includes('Search & Triage')).click()`);
    await waitFor(() => cdp.evalJs(`document.querySelectorAll('.triage-session-item .dot.s-done').length > 0`), "Green dot visible in Search & Triage");
    await cdp.evalJs(`document.querySelector('.triage-session-item .triage-mark-btn').click()`);
    await waitFor(
      () => cdp.evalJs(`document.querySelectorAll('.triage-session-item .dot.s-done').length === 0 && document.querySelectorAll('.triage-session-item .dot.s-idle').length > 0`),
      "Mark read turned green dot grey in Search & Triage",
    );
    console.log("PASS [9/10] Status dots: rail dots without numbers, tooltips present, Search & Triage has no badge, Mark read turns green -> grey");

    // 10. Normal dist/web build: the Atlas shell is live (saved am-shell-mode="atlas" is honored),
    //    and the toggle switches to the Classic full-width view and back.
    const normalRequests = [];
    cdp.on("Network.requestWillBeSent", (p) => {
      normalRequests.push(p.request.url);
    });
    await setViewport(cdp, 1280, 860);
    await cdp.send("Page.navigate", { url: `${normalSrv.origin}/` });
    await waitFor(() => cdp.evalJs(`Boolean(document.querySelector('.page'))`), "Normal build initial mount");
    await cdp.evalJs(`localStorage.setItem('am-shell-mode', JSON.stringify('atlas'))`);
    await cdp.send("Page.navigate", { url: `${normalSrv.origin}/?token=${normalSrv.token}` });
    await waitFor(
      () => cdp.evalJs(`document.querySelector('.page')?.getAttribute('data-shell-mode') === 'atlas' && document.querySelectorAll('.atlas-rail, .atlas-side').length > 0`),
      "Normal build rendered the live Atlas shell",
    );
    const atlasCheck = await cdp.evalJs(`({
      toggleBtns: document.querySelectorAll('.shell-toggle-btn').length,
    })`);
    assert(atlasCheck.toggleBtns >= 1, `Normal Atlas build must expose the Classic toggle: ${JSON.stringify(atlasCheck)}`);
    await cdp.evalJs(`document.querySelector('.shell-toggle-btn').click()`);
    await waitFor(
      () => cdp.evalJs(`document.querySelector('.page')?.getAttribute('data-shell-mode') === 'classic' && document.body.textContent.includes('Synthetic Classic Workstream')`),
      "Normal build toggled to Classic and rendered synthetic workstream",
    );
    const normalCheck = await cdp.evalJs(`({
      atlasRails: document.querySelectorAll('.atlas-rail, .atlas-side').length,
      toggleBtns: document.querySelectorAll('.shell-toggle-btn').length,
      connText: document.querySelector('.conn')?.textContent?.trim() || null,
    })`);
    assert(normalCheck.atlasRails === 0, `Classic view rendered Atlas rails: ${normalCheck.atlasRails}`);
    assert(normalCheck.toggleBtns === 1, `Classic view must expose the Atlas toggle: ${normalCheck.toggleBtns}`);
    assert(normalCheck.connText === "live", `Expected synthetic SSE live state, got: ${normalCheck.connText}`);
    await cdp.evalJs(`document.querySelector('.shell-toggle-btn').click()`);
    await waitFor(
      () => cdp.evalJs(`document.querySelector('.page')?.getAttribute('data-shell-mode') === 'atlas'`),
      "Normal build toggled back to Atlas",
    );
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
    const normalLeaks = normalRequests.filter((u) => {
      if (u.startsWith("data:") || u.startsWith("blob:")) return false;
      const parsed = new URL(u);
      return parsed.origin !== normalSrv.origin || parsed.port === "7777";
    });
    assert(normalLeaks.length === 0, `Normal-build regression leaked requests outside synthetic server: ${JSON.stringify(normalLeaks)}`);
    assert(pageErrors.length === 0, `Uncaught page errors after normal build check: ${JSON.stringify(pageErrors)}`);
    assert(consoleErrors.length === 0, `Console errors after normal build check: ${JSON.stringify(consoleErrors)}`);
    console.log("PASS [9/9] Normal dist/web build serves the live Atlas shell (saved pref honored, Classic toggle both ways, synthetic SSE verified, message dialog waits for the token)");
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
