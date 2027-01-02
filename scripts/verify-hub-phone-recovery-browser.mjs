// Loads the phone preview again while a message is on its way, in headless Chrome with a profile of its own. Also ends
// the page's process without a warning, as a phone does with a page in the background. Invented data only.
// Run `npm run build:fixture` first. HUB_PHONE_SHOTS=<folder> saves pictures.
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const dir = path.resolve(import.meta.dirname, "../dist-fixture/web");
const chrome = process.env.CHROME_BIN || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const shots = process.env.HUB_PHONE_SHOTS;
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".woff2": "font/woff2" };
const WORDS = "Invented: is the drift gone?";
/** What the tab keeps for the scene and person in its address, as [key, value]. */
const KEPT = `(() => { const q = new URLSearchParams(location.search); return Object.entries(sessionStorage).map(([k, v]) => [JSON.parse(k), JSON.parse(v)]).filter(([k]) => k[1] === q.get("scene") && k[2] === q.get("owner")); })()`;
assert(fs.existsSync(path.join(dir, "hub-phone.html")), "Run npm run build:fixture first.");

const asked = [];
const server = http.createServer((req, res) => {
  asked.push(`${req.method} ${req.url}`);
  const file = path.join(dir, path.normalize(new URL(req.url, "http://x").pathname));
  if (req.method !== "GET" || !file.startsWith(dir + path.sep) || !fs.existsSync(file)) return void res.writeHead(404).end();
  res.writeHead(200, { "content-type": TYPES[path.extname(file)] ?? "application/octet-stream" });
  fs.createReadStream(file).pipe(res);
});
await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
const origin = `http://127.0.0.1:${server.address().port}`;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "am-hub-phone-recovery-"));
const proc = spawn(chrome, ["--headless=new", "--disable-gpu", "--no-first-run", "--disable-background-networking", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });

async function attach(port, target) {
  const ws = new WebSocket(target.webSocketDebuggerUrl ?? `ws://127.0.0.1:${port}/devtools/page/${target}`);
  await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = no; });
  let seq = 0, crashed = () => {};
  const waiting = new Map(), problems = [];
  ws.onmessage = ({ data }) => {
    const m = JSON.parse(data);
    if (m.id) { const [ok, no] = waiting.get(m.id); waiting.delete(m.id); return m.error ? no(new Error(m.error.message)) : ok(m.result); }
    if (m.method === "Inspector.targetCrashed") crashed();
    if (m.method === "Runtime.exceptionThrown") problems.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text);
  };
  const send = (method, params = {}) => new Promise((ok, no) => { waiting.set(++seq, [ok, no]); ws.send(JSON.stringify({ id: seq, method, params })); });
  const js = async (expression) => {
    const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  };
  const until = async (test, what) => {
    for (const end = Date.now() + 8000; Date.now() < end; await new Promise((ok) => setTimeout(ok, 50))) if (await js(test).catch(() => false)) return;
    throw new Error(`Timed out: ${what}. The page says: ${await js("document.body.innerText").catch(() => "nothing")}`);
  };
  for (const domain of ["Page", "Runtime", "Inspector"]) await send(`${domain}.enable`);
  await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 3, mobile: true });
  const ready = (part = "") => until(`document.readyState === "complete" && !!document.querySelector(".hp-foot textarea") && !window.__old && location.search.includes(${JSON.stringify(part)})`, `page ${part}`);
  return {
    send, js, until, problems,
    open: async (query) => { await js("window.__old = true"); await send("Page.navigate", { url: `${origin}/hub-phone.html?${query}` }); await ready(query); },
    reload: async () => { await js("window.__old = true"); await send("Page.reload"); await ready(); },
    /** The page gets no event and no time to save anything. */
    kill: async () => {
      const gone = new Promise((ok) => { crashed = ok; });
      void send("Page.crash").catch(() => {});
      await gone;
      await send("Page.reload");
      await ready();
    },
    type: async (text) => {
      await js(`(() => { const t = document.querySelector(".hp-foot textarea"); t.focus(); t.select(); })()`);
      await send("Input.insertText", { text });
    },
    press: (words) => js(`[...document.querySelectorAll(".hp-foot button")].find((e) => e.textContent === ${JSON.stringify(words)}).click()`),
    draft: () => js(`document.querySelector(".hp-foot textarea").value`),
    text: () => js(`document.querySelector(".hp").innerText`),
    /** What arrived at the pretended Hub, by ID, in this scene and for this person. */
    arrived: () => js(`${KEPT}.filter(([k]) => k[0] === "atlas-phone-preview-hub").flatMap(([, v]) => v.map((m) => m.id))`),
    savedIds: () => js(`${KEPT}.filter(([k]) => k[0] === "atlas-phone-preview").flatMap(([, v]) => v.messages.map((m) => m.id))`),
    shot: async (name) => {
      if (!shots) return;
      fs.mkdirSync(shots, { recursive: true });
      await js("document.fonts.ready.then(() => true)");
      fs.writeFileSync(path.join(shots, `${name}.png`), Buffer.from((await send("Page.captureScreenshot", { format: "png" })).data, "base64"));
    },
  };
}

try {
  const port = await new Promise((ok, no) => {
    let out = "";
    const timer = setTimeout(() => no(new Error(`Chrome did not start: ${out}`)), 15_000);
    proc.stderr.on("data", (d) => {
      const found = /listening on ws:\/\/[^:]+:(\d+)/.exec((out += d));
      if (found) { clearTimeout(timer); ok(found[1]); }
    });
  });
  const targets = async () => (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).filter((t) => t.type === "page");
  const page = await attach(port, (await targets())[0]);

  for (const way of ["reload", "kill"]) {
    const owner = way === "reload" ? "owner-a" : "owner-b";

    // A draft comes back, and nothing starts.
    await page.open(`scene=first&owner=${owner}`);
    await page.type("Half a thou");
    await page[way]();
    await page.until(`document.querySelector(".hp-foot textarea").value === "Half a thou"`, "draft after a reload");
    assert((await page.text()).includes("Nothing is running"));
    assert.deepEqual(await page.arrived(), []);

    // The message arrived, but its answer did not. The page says what it does not know, and waits for the user.
    await page.open(`scene=lost&owner=${owner}`);
    await page.type(WORDS);
    await page.press("Send and start assistant");
    await page.until(`document.querySelector(".hp-foot button").textContent === "Sending…"`, "on its way");
    const [id] = await page.arrived();
    assert.deepEqual(await page.savedIds(), [id], "The ID was not saved with the message");
    await page[way]();
    await page.until(`document.querySelector(".hp-bad")?.textContent.includes("It is not known whether this arrived")`, "lost answer");
    assert.equal(await page.draft(), WORDS);
    assert((await page.text()).includes("The assistant may have started") && !(await page.text()).includes("Nothing is running"));
    await new Promise((ok) => setTimeout(ok, 900));
    assert.deepEqual(await page.arrived(), [id], "Something was sent without the user");
    assert.deepEqual(await page.savedIds(), [id]);
    await page.shot(`after-${way}`);

    // Other words have to wait. They survive too.
    await page.type("Invented: something new");
    await page[way]();
    await page.until(`document.querySelector(".hp-earlier blockquote")?.textContent === ${JSON.stringify(WORDS)}`, "earlier message");
    assert.equal(await page.draft(), "Invented: something new");
    assert(await page.js(`document.querySelector(".hp-foot [type=submit]").disabled`), "New words could start a second assistant");
    const fits = await page.js(`[...document.querySelectorAll(".hp-foot button")].every((e) => e.getBoundingClientRect().height >= 43.5 && e.getBoundingClientRect().bottom <= innerHeight) && document.documentElement.scrollWidth <= innerWidth`);
    assert(fits, "The buttons do not fit");
    await page.shot(`earlier-after-${way}`);
    await page.press("Try the earlier message again");
    await page.until(`document.querySelectorAll(".hp-talk li").length === 1 && !document.querySelector(".hp-earlier")`, "earlier message settled");
    assert.deepEqual(await page.arrived(), [id], "The second try was another message");
    assert.equal(await page.draft(), "Invented: something new");

    // The conversation already shows it after the reload, so there is nothing to ask.
    await page.open(`scene=found&owner=${owner}`);
    await page.type(WORDS);
    await page.press("Send and start assistant");
    await page.until(`document.querySelector(".hp-foot button").textContent === "Sending…"`, "on its way");
    await page[way]();
    await page.until(`document.querySelectorAll(".hp-talk li").length === 1 && document.querySelector(".hp-foot textarea").value === ""`, "the conversation shows it");
    assert(!(await page.text()).includes("not known"));
    assert.equal((await page.savedIds()).length, 0, "A settled message is still saved");
  }
  console.log("PASS a draft and a message without an answer survive a reload and a killed page, nothing is sent alone, and one message arrives once");

  // In the same browser tab, another person and another project see nothing of it.
  const SECRET = "Invented: for one pair of eyes";
  await page.open("scene=unclear&owner=owner-a");
  await page.type(SECRET);
  const choose = (id) => page.js(`(() => { const s = document.querySelector(".hp-project select"); s.value = ${JSON.stringify(id)}; s.dispatchEvent(new Event("change", { bubbles: true })); })()`);
  await choose("ovens");
  await page.until(`document.querySelector(".hp h1").textContent === "Bread oven timer" && document.querySelector(".hp-foot textarea").value === "" && !document.querySelector(".hp-foot textarea").readOnly`, "other project");
  await page.open("scene=unclear&owner=owner-b");
  await page.until(`!document.querySelector(".hp-foot textarea").readOnly`, "other person");
  assert(!(await page.js("document.documentElement.outerHTML")).includes(SECRET), "Words of another person are on the page");
  assert.equal(await page.draft(), "");
  await page.open("scene=unclear&owner=owner-a");
  await page.until(`document.querySelector(".hp-foot textarea").value === ${JSON.stringify(SECRET)}`, "back to the first person");

  // Nothing is left for later: no lasting storage, no address, no request. A new tab knows nothing.
  const lasting = await page.js(`(async () => ({ local: localStorage.length, cookie: document.cookie, dbs: (await indexedDB.databases()).length, caches: (await caches.keys()).length, url: location.href }))()`);
  assert.deepEqual({ ...lasting, url: 0 }, { local: 0, cookie: "", dbs: 0, caches: 0, url: 0 });
  assert(!lasting.url.includes("Invented"));
  const { targetId } = await page.send("Target.createTarget", { url: `${origin}/hub-phone.html?scene=unclear&owner=owner-a` });
  const fresh = await attach(port, targetId);
  await fresh.until(`document.querySelector(".hp-foot textarea") && !document.querySelector(".hp-foot textarea").readOnly`, "new tab");
  assert.equal(await fresh.draft(), "");
  assert.deepEqual([...page.problems, ...fresh.problems], [], "Errors on the page");
  assert.deepEqual(asked.filter((r) => !/^GET \/(hub-phone\.html|assets\/|fonts\/|favicon\.ico)/.test(r) || decodeURIComponent(r).includes("Invented")), [], "Requests that the page must not make");
  console.log("PASS another person, project or tab sees nothing, and no words reach lasting storage, an address or a request");
} finally {
  proc.kill("SIGTERM");
  await new Promise((ok) => { proc.exitCode !== null || proc.signalCode ? ok() : proc.once("exit", ok); setTimeout(ok, 2000).unref(); });
  server.close();
  fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
}
