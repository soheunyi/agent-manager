// Uses the built research page in headless Chrome at iPhone sizes, with a profile of its own and a server made up here.
// The server follows the rules and the content policy of the page entry on the Hub (docs/phone-research-page.md).
// Invented data only. Run `npm run build:phone-research` first. PHONE_RESEARCH_SHOTS=<folder> saves pictures.
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const dir = path.resolve(import.meta.dirname, "../dist/phone-research");
const chrome = process.env.CHROME_BIN || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const shots = process.env.PHONE_RESEARCH_SHOTS;
const ROOT = "/phone/research/";
const TYPES = { ".js": "text/javascript", ".css": "text/css", ".woff2": "font/woff2", ".woff": "font/woff", ".ttf": "font/ttf", ".txt": "text/plain" };
const POLICY = "default-src 'none'; script-src 'self'; style-src 'self'; style-src-attr 'unsafe-inline'; font-src 'self' data:; img-src 'self' data:; " +
  "connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'";
assert(fs.existsSync(path.join(dir, "index.html")), "Run npm run build:phone-research first.");
// The Hub reads the page once, and knows each file by its name after the root.
const page = fs.readFileSync(path.join(dir, "index.html"));
const files = new Map(fs.readdirSync(dir, { recursive: true }).filter((f) => f !== "index.html" && fs.statSync(path.join(dir, f)).isFile())
  .map((f) => [f.split(path.sep).join("/"), { type: TYPES[path.extname(f)], body: fs.readFileSync(path.join(dir, f)) }]));
for (const [name, { type }] of files) assert(type, `${name} has no type in the document`);

const COOKIE = "am_phone=invented";
const TIDES = "aaaaaaaa-0000-4000-8000-000000000001", OVENS = "bbbbbbbb-0000-4000-8000-000000000002";
const HOUR = 3_600_000;
const long = "A long line without an end that has to wrap on a narrow phone, with a_name_that_has_no_space_in_it_at_all_and_goes_on_and_on.";
const copyOf = (round) => ({
  title: "Tide gauges on the north shore",
  copy: {
    copiedAt: Date.now() - 3 * HOUR + round * HOUR, omitted: 1, current: true,
    records: [
      { id: "record-a", title: `Correct for air pressure first${round ? ", round two" : ""}`, date: "2026-12-30", significance: "major", superseded: false },
      { id: "record-b", title: "The drift is $\\sqrt{t}$ and not linear", date: "2026-12-20", significance: "standard", superseded: false },
      { id: "record-c", title: "Use the south gauge as a reference", date: "2026-11-02", significance: "major", superseded: true },
      { id: "record-d", title: "Rename the plots", date: "2026-10-01", significance: "minor", superseded: false },
      { id: "record-e", title: long, date: "2025", significance: null, superseded: false },
    ],
    notes: [{ id: "note-a", title: "Cold nights" }, { id: "note-b", title: "" }],
  },
  texts: {
    current: `# Where it stands${round ? " now" : ""}\n\nThe drift is **gone** after the correction. See [the plot](/invented/plot.png) and [a page](https://elsewhere.invalid/x).\n\n| Gauge | Drift |\n|---|---|\n| North | 0.2 |\n| South | 1.9 |`,
    "record-a": "Pressure explains *most* of it.\n\n- first\n- second", "record-b": "The fit: $$\\mathcal{D}(t) = \\sqrt{\\frac{t}{\\tau}} \\int_0^1 x\\,dx$$ with $\\tau = 3$.",
    "record-c": "An old choice.", "record-d": "Names only.", "record-e": long, "note-a": "Does the drift come back when it freezes?", "note-b": "Only a thought.",
  },
});
const world = {
  access: true, allowed: [TIDES, OVENS], down: false, slow: new Map(), stale: null,
  projects: {
    [TIDES]: { version: "t1", ...copyOf(0) },
    [OVENS]: { version: "o1", title: "Bread ovens", copy: { copiedAt: Date.now() - 30 * HOUR, omitted: 0, current: false, records: [], notes: [{ id: "note-a", title: "Timer" }] }, texts: { "note-a": "Ring twice." } },
  },
};
const asked = [];
const server = http.createServer(async (req, res) => {
  for (const [k, v] of Object.entries({ "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "x-frame-options": "DENY", "cross-origin-resource-policy": "same-origin" })) res.setHeader(k, v);
  const entry = { method: req.method, url: req.url, pinned: req.headers["if-match"], site: req.headers["sec-fetch-site"], status: 0 };
  asked.push(entry);
  const send = (status, type, body, more = {}) => {
    entry.status = status;
    res.writeHead(status, { "content-type": type, "content-security-policy": type.startsWith("application/json") ? "default-src 'none'" : POLICY, ...more }).end(body);
  };
  const json = (status, body, more) => send(status, "application/json; charset=utf-8", JSON.stringify(body), more);
  if (!req.url.startsWith(ROOT)) return json(404, { error: "Not found." });
  const at = req.url.slice(ROOT.length);
  if (req.method !== "GET") return json(405, { error: "Only reading is possible here." });
  if (at !== "" && entry.site !== "same-origin") return json(403, { error: "Open this from the research page." });
  if (world.slow.has(at)) await world.slow.get(at);
  if (!req.headers.cookie?.includes(COOKIE)) return at === "" ? send(401, "text/html; charset=utf-8", "<!doctype html><link rel=icon href=data:,><title>Form</title><p>The form of the server</p>") : json(401, { error: "Sign in on the research page." });
  const mine = world.access ? world.allowed : [];
  if (at === "") return mine.length ? send(200, "text/html; charset=utf-8", page) : send(403, "text/html; charset=utf-8", "<!doctype html><link rel=icon href=data:,><title>Form</title><p>The form of the server</p>");
  if (!at.startsWith("api/")) return !mine.length ? json(403, { error: "No access." }) : files.has(at) ? send(200, files.get(at).type, files.get(at).body) : json(404, { error: "Not found." });
  if (world.down) return json(503, { error: "Not available now. Try again." });
  if (at === "api/projects") return json(200, { projects: mine });
  const [, , id, items, item] = at.split("/"), project = world.projects[id];
  if (!project || !mine.includes(id)) return json(403, { error: "No access." });
  const etag = { etag: `"${project.version}"` };
  if (!items) return json(200, { format: 1, project: id, title: project.title, copy: project.copy, sync: { laptopSeenAt: Date.now() - 2 * HOUR, stale: world.stale } }, etag);
  if (!entry.pinned) return json(428, { error: "Say which version." });
  if (entry.pinned !== etag.etag) return json(412, { error: "This project has a newer copy." });
  return project.texts[item] === undefined ? json(404, { error: "Not in this copy." }) : json(200, { format: 1, id: item, text: project.texts[item] }, etag);
});
await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
const origin = `http://127.0.0.1:${server.address().port}`;
const items = () => asked.filter((a) => a.url.includes("/items/"));

const profile = fs.mkdtempSync(path.join(os.tmpdir(), "am-phone-research-"));
const proc = spawn(chrome, ["--headless=new", "--disable-gpu", "--no-first-run", "--use-mock-keychain", "--disable-background-networking", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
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
  const waiting = new Map(), problems = [], requests = [];
  const send = (method, params = {}) => new Promise((ok, no) => { waiting.set(++seq, [ok, no]); ws.send(JSON.stringify({ id: seq, method, params })); });
  ws.onmessage = ({ data }) => {
    const m = JSON.parse(data);
    if (m.id) { const [ok, no] = waiting.get(m.id); waiting.delete(m.id); return m.error ? no(new Error(m.error.message)) : ok(m.result); }
    if (m.method === "Runtime.exceptionThrown") problems.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text);
    if (m.method === "Runtime.consoleAPICalled" && m.params.type === "error") problems.push(JSON.stringify(m.params.args).slice(0, 300));
    if (m.method === "Log.entryAdded" && m.params.entry.source === "security") problems.push(m.params.entry.text.slice(0, 200));
    if (m.method === "Network.requestWillBeSent") requests.push(m.params.request.url);
  };
  for (const domain of ["Page", "Runtime", "Network", "Log"]) await send(`${domain}.enable`);
  const size = (width, height) => send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 3, mobile: true });
  const theme = (value) => send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value }] });
  await send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
  await size(390, 844);
  const js = async (expression) => {
    const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, userGesture: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  };
  const text = () => js("document.body.innerText");
  const until = async (test, what) => {
    for (const end = Date.now() + 8000; Date.now() < end; await new Promise((ok) => setTimeout(ok, 40))) if (typeof test === "string" ? await js(test).catch(() => false) : await test()) return;
    throw new Error(`Timed out: ${what}. The page says: ${await text().catch(() => "nothing")}`);
  };
  const says = (words) => until(`document.body.innerText.includes(${JSON.stringify(words)})`, words);
  /** A finger on the middle of the element. */
  const tap = async (selector, words = "") => {
    const find = `[...document.querySelectorAll(${JSON.stringify(selector)})].find((e) => e.textContent.includes(${JSON.stringify(words)}))`;
    await until(`!!${find}`, `${selector} ${words}`);
    // A text above that loads, or a font, moves it. So wait until it stands still.
    let point = null;
    await until(async () => {
      const was = point;
      point = await js(`(() => { const e = ${find}; if (!e) return null; e.scrollIntoView({ block: "center" }); const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + Math.min(r.height / 2, 22) }; })()`);
      await new Promise((ok) => setTimeout(ok, 60));
      return point !== null && JSON.stringify(point) === JSON.stringify(was);
    }, `${selector} ${words} stands still`);
    await send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
    await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  };
  const choose = (id) => js(`(() => { const s = document.querySelector(".hp-project select"); s.value = "${id}"; s.dispatchEvent(new Event("change", { bubbles: true })); })()`);
  const comeBack = () => js(`document.dispatchEvent(new Event("visibilitychange"))`);
  const open = async () => {
    await js("window.__old = true");
    await send("Page.navigate", { url: origin + ROOT });
    await until(`!window.__old && document.readyState === "complete"`, "page");
  };
  const shot = async (name) => {
    if (!shots) return;
    fs.mkdirSync(shots, { recursive: true });
    await js("document.fonts.ready.then(() => true)");
    fs.writeFileSync(path.join(shots, `${name}.png`), Buffer.from((await send("Page.captureScreenshot", { format: "png" })).data, "base64"));
  };

  // Without the cookie the server shows its own form, and nothing of the page.
  await open();
  await says("The form of the server");
  await send("Network.setCookie", { name: "am_phone", value: "invented", url: origin + ROOT, path: "/phone", httpOnly: true, sameSite: "Strict" });

  // Only what was opened is loaded, and KaTeX only with the first formula.
  await open();
  await says("The drift is gone after the correction");
  await until(() => asked.some((a) => a.url.endsWith(OVENS)), "title of the other project");
  assert.deepEqual(items().map((a) => a.url.split("/items/")[1]), ["current"], "A text was loaded that nobody opened");
  assert(!asked.some((a) => /KaTeX|formula/.test(a.url)), "KaTeX came without a formula");
  assert.equal(await js(`document.querySelectorAll(".ov-prose a").length`), 1);
  assert(await js(`document.fonts.ready.then(() => [...document.fonts].some((f) => f.family.includes("Atkinson Hyperlegible Next") && f.status === "loaded"))`), "The font of Atlas is missing");
  for (const words of ["Confirmed.", "Laptop last seen", "The laptop left 1 file out", "Superseded", "Significance not set"]) await says(words);
  await shot("history-light");
  await tap(".hp-record summary", "not linear");
  await until(`document.querySelectorAll(".hp-record .katex").length === 2`, "formulas");
  await js("document.fonts.ready.then(() => true)");
  assert(asked.some((a) => /assets\/KaTeX_.*woff2$/.test(a.url)), "No font of KaTeX was loaded");
  assert(await js(`getComputedStyle(document.querySelector(".katex .mfrac .vlist > span")).top !== "auto"`), "The policy took the sizes out of a formula");
  await js(`document.querySelector(".ov-tex.is-display").scrollIntoView({ block: "center" })`);
  await shot("formula-light");
  await tap("[role=tab]", "Notes");
  await tap(".hp-record summary", "Cold nights");
  await says("Does the drift come back");
  await says("Tentative.");
  await shot("notes-light");
  await tap("[role=tab]", "History");
  await until(`document.querySelectorAll(".hp-record .katex").length === 2`, "a text that stays open");
  await tap(".rs-levels button", "Minor");
  await until(`document.querySelectorAll(".hp-record").length === 1 && document.body.innerText.includes("Rename the plots")`, "only minor records");
  await tap(".rs-levels button", "All");
  assert(items().every((a) => a.pinned === '"t1"' && a.status === 200));
  assert.equal(new Set(items().map((a) => a.url)).size, items().length, "A text was loaded twice");
  console.log("PASS only opened texts are loaded, each with its version, and KaTeX with its local fonts comes with the first formula");

  // A newer copy. What is shown stays until the user changes.
  Object.assign(world.projects[TIDES], { version: "t2", ...copyOf(1) });
  await tap(".hp-record summary", "Correct for air pressure first");
  await says("Show the newer copy to read it.");
  assert.equal(items().at(-1).status, 412);
  for (const words of ["The drift is gone", "A newer copy is here"]) await says(words);
  assert(!(await text()).includes("round two"), "The newer copy came by itself");
  const refused = items().length;
  await tap(".hp-record summary", "Rename the plots");
  await new Promise((ok) => setTimeout(ok, 300));
  assert.equal(items().length, refused, "It asked again with a version that is gone");
  await shot("newer-light");
  await tap(".pr-news button", "Show the newer copy");
  await says("round two");
  await says("Names only.");
  await says("Where it stands now");
  assert(items().slice(refused).every((a) => a.pinned === '"t2"' && a.status === 200), "A text of the old version was asked");
  // It can also be found when the page comes back to the front.
  Object.assign(world.projects[TIDES], { version: "t3" });
  await comeBack();
  await says("A newer copy is here");
  await tap(".pr-news button", "Show the newer copy");
  await until(`!document.body.innerText.includes("A newer copy is here")`, "newest copy");
  console.log("PASS after 412 the shown copy stays, and only the user changes to the newer one");

  // The Hub is away.
  world.stale = { reason: "away", since: Date.now() - 2 * HOUR };
  await comeBack();
  await says("No recent word from the laptop");
  world.down = true;
  await comeBack();
  await says("What was loaded before stays here.");
  await says("Names only.");
  await shot("away-light");
  world.down = false;
  await tap(".pr-news button", "Try again");
  await until(`!document.body.innerText.includes("does not answer")`, "answer again");

  // Another project, while a text of the first one is still on its way.
  let letGo;
  world.slow.set(`api/projects/${TIDES}/items/record-c`, new Promise((ok) => { letGo = ok; }));
  await tap(".hp-record summary", "Use the south gauge");
  await until(() => items().some((a) => a.url.endsWith("record-c")), "slow text");
  await choose(OVENS);
  assert(!(await text()).includes("gone after the correction"), "The old project stays on the screen");
  letGo();
  await says("This copy has no records.");
  await tap("[role=tab]", "Notes");
  await tap(".hp-record summary", "Timer");
  await says("Ring twice.");
  assert(!/An old choice|Cold nights/.test(await text()), "A late answer came on the screen");
  await choose(TIDES);
  await tap("[role=tab]", "History");
  await says("gone after the correction");
  console.log("PASS another project drops the first one at once, and its late answer is ignored");

  // It fits, and can be used with a thumb.
  await tap(".hp-record summary", "not linear");
  await tap(".hp-record summary", "A long line");
  await says("The fit:");
  for (const [width, height] of [[320, 568], [375, 553], [390, 844], [430, 932], [844, 390]]) {
    await size(width, height);
    for (const tab of ["Notes", "History"]) {
      await js(`[...document.querySelectorAll("[role=tab]")].find((t) => t.textContent === "${tab}").click()`);
      const bad = await js(`(() => {
        const out = [], name = (e) => e.tagName + " " + e.textContent.slice(0, 30);
        if (document.documentElement.scrollWidth > innerWidth) out.push("page is too wide");
        for (const e of document.querySelectorAll(".hp-scroll, .hp-head, .pr-news")) if (e.scrollWidth > e.clientWidth) out.push(e.className + " is too wide");
        for (const e of document.querySelectorAll(".hp :is(button, summary, select, .ov-btn)")) {
          const r = e.getBoundingClientRect();
          if (r.height < 43.5) out.push(name(e) + " is " + r.height + "px high");
          if (r.right > innerWidth + 0.5 || r.left < -0.5) out.push(name(e) + " is cut off");
        }
        for (const e of document.querySelectorAll(".hp select")) if (parseFloat(getComputedStyle(e).fontSize) < 16) out.push("small field");
        return out;
      })()`);
      assert.deepEqual(bad, [], `${tab}, ${width}x${height}`);
    }
  }
  await size(390, 844);
  await theme("dark");
  await js(`document.querySelector(".hp-scroll").scrollTop = 0`);
  await shot("history-dark");
  console.log("PASS it fits from 320 to 430 px and on its side, with targets of 44 px");

  // Nothing is left behind in the browser. Then the access goes.
  const kept = await js(`(async () => JSON.stringify([{ ...localStorage }, { ...sessionStorage }, await indexedDB.databases(), await caches.keys(), (await navigator.serviceWorker?.getRegistrations())?.length ?? 0, document.cookie, location.href, history.state, document.title]))()`);
  assert.equal(kept, JSON.stringify([{}, {}, [], [], 0, "", origin + ROOT, null, "Research · Project Atlas"]), "The browser keeps something");
  for (const [what, lose, title] of [["the grant", () => { world.access = false; }, "No access"], ["the sign-in", () => send("Network.deleteCookies", { name: "am_phone", url: origin + ROOT, path: "/phone" }), "Sign in again"]]) {
    await lose();
    await tap(".hp-record summary", "Use the south gauge");
    await says(title);
    const left = await js("document.documentElement.outerHTML");
    for (const words of ["Tide gauges", "Bread ovens", "pressure", "drift", "Cold nights"]) assert(!left.includes(words), `After ${what} is gone, the page still has: ${words}`);
    const before = asked.length;
    await comeBack();
    await new Promise((ok) => setTimeout(ok, 300));
    assert.equal(asked.length, before, "It goes on asking without access");
    await shot(what === "the grant" ? "no-access-dark" : "sign-in-dark");
    await tap("a", "Open the page again");
    await says("The form of the server");
    if (what === "the grant") {
      world.access = true;
      await open();
      await says("gone after the correction");
    }
  }
  console.log("PASS lost access takes every text off the page, and the server shows its own form");

  const wrong = requests.filter((r) => !r.startsWith("data:") && (!r.startsWith(origin + ROOT) || r.includes("?")));
  assert.deepEqual(wrong, [], "Requests to another place or with a query");
  const known = /^\/phone\/research\/(?:|assets\/[\w.-]+|fonts\/[\w.-]+|api\/projects(?:\/[0-9a-f-]{36}(?:\/items\/[a-z0-9-]+)?)?)$/;
  assert.deepEqual(asked.filter((a) => a.method !== "GET" || !known.test(a.url)).map((a) => `${a.method} ${a.url}`), [], "Requests that the page must not make");
  assert.deepEqual(asked.filter((a) => a.status === 404 || a.status === 428).map((a) => a.url), [], "Files or texts that are missing");
  const built = [...files].filter(([name]) => /\.(js|css)$/.test(name)).map(([, f]) => f.body.toString("utf8")).join("");
  for (const words of ["Invented data", "atlas-phone-preview", "Fixture Network Isolation", "Send and start assistant", "sessionStorage", "/api/open-file"]) assert(!built.includes(words), `The build holds: ${words}`);
  assert.deepEqual(problems, [], "Errors on the page");
  console.log(`PASS ${asked.length} requests, all to read and all under ${ROOT}, without a query, an error or a breach of the policy`);
} finally {
  proc.kill("SIGTERM");
  await new Promise((ok) => { proc.exitCode !== null || proc.signalCode ? ok() : proc.once("exit", ok); setTimeout(ok, 2000).unref(); });
  server.closeAllConnections();
  server.close();
  fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
}
