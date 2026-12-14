// Run a headless mobile-size smoke test with an isolated Chrome profile.
// Only synthetic reports and a fake HTTP responder. No credentials, clients,
// device connections, notification delivery or real action execution.
import { execFile } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import assert from "node:assert/strict";
import { controlPage } from "../server/hubControlPage.ts";
import { phoneSignInPage } from "../server/phoneSignIn.ts";

const widths = [320, 390, 540, 840];
const chrome = process.env.CHROME_BIN || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const sent = [];
const base = { pane: "w1:p1", provider: "codex", session: "one", revision: "r1", status: "blocked" };
const desktop = { pane: "codex-app:" + "a".repeat(100), provider: "codex-app", session: "a".repeat(100), status: "recent", revision: "r2" };
const reports = [
  { machine: "laptop", received: 100, offline: false, recent: [], actions: [
    { id: "demo", kind: "browser.open", name: "view-dashboard", state: "pending", target: "https://example.invalid" },
  ], agents: [
    { ...base, approval: "npm test", summary: "<img src=x onerror=alert(1)>" },
    { ...base, pane: "w1:p2", session: "two", status: "done" },
  ] },
  { machine: "cpu", received: 50, offline: true, recent: [], actions: [], agents: [desktop, base] },
];
const fixture = http.createServer(async (req, res) => {
  if (req.url === "/phone/control/status" && req.method === "GET") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(reports));
    return;
  }
  if (req.url === "/phone/control/actions" && req.method === "POST") {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    sent.push({ header: req.headers["x-am-control"], body: JSON.parse(Buffer.concat(chunks).toString()) });
    res.writeHead(200);
    res.end("{}");
    return;
  }
  if (req.url === "/phone/control/" || req.url === "/phone/") {
    const page = req.url === "/phone/" ? phoneSignInPage() : {
      html: controlPage("fixturevalue"),
      policy: "default-src 'none'; script-src 'nonce-fixturevalue'; style-src 'nonce-fixturevalue'; connect-src 'self'; form-action 'none'; frame-ancestors 'self'",
    };
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-security-policy": page.policy.replace("frame-ancestors 'none'", "frame-ancestors 'self'") });
    res.end(page.html);
    return;
  }
  if (req.url !== "/") { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { "content-type": "text/html" });
  res.end(`<body>Checking<script>
    const frames = [];
    for (const width of ${JSON.stringify(widths)}) {
      for (const src of ["/phone/", "/phone/control/"]) {
        const frame = document.createElement("iframe");
        frame.width = width;
        frame.height = 750;
        frame.src = src;
        document.body.append(frame);
        frames.push(frame);
      }
    }
    async function check() {
      try {
        for (const frame of frames) {
          const doc = frame.contentDocument;
          const login = frame.src.endsWith("/phone/");
          if (!doc || (login ? !doc.querySelector("input[type=password]") : doc.querySelectorAll("article").length !== 5)) return;
          if (doc.documentElement.scrollWidth > doc.documentElement.clientWidth) throw Error("Overflow " + frame.width + " " + frame.src);
          if (doc.querySelector("img")) throw Error("Summary became markup");
          if (login) continue;
          const buttons = [...doc.querySelectorAll("button")].map(b => b.textContent);
          if (buttons.join("|") !== "Refresh|Deny|Run once|Approve once|Stop turn|Send instruction|Queue for reconnect (24 hours)") throw Error(buttons.join("|"));
        }
        clearInterval(timer);
        const doc = frames[1].contentDocument;
        [...doc.querySelectorAll("button")].find(b=>b.textContent==="Deny").click();
        const done = setInterval(() => {
          if (doc.querySelector("[role=status]").textContent.includes("Decision recorded")) {
            clearInterval(done);
            document.body.textContent="HUB_FIXTURE_OK";
          }
        }, 50);
      } catch (err) { clearInterval(timer); document.body.textContent="FAILED: " + err.message; }
    }
    const timer = setInterval(check, 50);
  </script></body>`);
});
const root = fs.mkdtempSync(path.join(os.tmpdir(), "hub-chrome-"));
try {
  fixture.listen(0, "127.0.0.1");
  await once(fixture, "listening");
  const { stdout } = await promisify(execFile)(chrome, [
    "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
    "--disable-background-networking", "--disable-sync", "--disable-component-update",
    "--user-data-dir=" + root, "--virtual-time-budget=5000", "--dump-dom",
    "http://127.0.0.1:" + fixture.address().port + "/",
  ], { timeout: 25000 });
  assert.match(stdout, /<body>HUB_FIXTURE_OK<\/body>/);
  assert.deepEqual(sent, [{ header: "1", body: { machine: "laptop", id: "demo", approve: false } }]);
  console.log("Phone sign-in and control passed at", widths.join(", "), "px. One synthetic denial, no real action.");
} finally {
  fixture.close();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
