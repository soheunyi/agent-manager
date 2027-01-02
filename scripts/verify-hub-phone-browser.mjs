// Opens the phone view of the Hub at iPhone sizes, in headless Chrome with a profile of its own. Invented data only.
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
const SCENES = ["up-to-date", "stale", "partial", "empty", "first", "unclear", "talking", "returning", "returned"];
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".woff2": "font/woff2" };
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
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "am-hub-phone-"));
const proc = spawn(chrome, ["--headless=new", "--disable-gpu", "--no-first-run", "--disable-background-networking", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });

try {
  const port = await new Promise((ok, no) => {
    let out = "";
    const timer = setTimeout(() => no(new Error(`Chrome did not start: ${out}`)), 15_000);
    proc.stderr.on("data", (d) => {
      const found = /listening on ws:\/\/[^:]+:(\d+)/.exec((out += d));
      if (found) { clearTimeout(timer); ok(found[1]); }
    });
  });
  const page = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((t) => t.type === "page");
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = no; });
  let seq = 0;
  const waiting = new Map(), problems = [], requests = [];
  ws.onmessage = ({ data }) => {
    const m = JSON.parse(data);
    if (m.id) { const [ok, no] = waiting.get(m.id); waiting.delete(m.id); return m.error ? no(new Error(m.error.message)) : ok(m.result); }
    if (m.method === "Runtime.exceptionThrown") problems.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text);
    if (m.method === "Runtime.consoleAPICalled" && m.params.type === "error") problems.push(JSON.stringify(m.params.args));
    if (m.method === "Network.requestWillBeSent") requests.push(`${m.params.request.method} ${m.params.request.url}`);
  };
  const send = (method, params = {}) => new Promise((ok, no) => { waiting.set(++seq, [ok, no]); ws.send(JSON.stringify({ id: seq, method, params })); });
  const js = async (expression) => {
    const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  };
  const until = async (test, what) => {
    for (const end = Date.now() + 8000; Date.now() < end; await new Promise((ok) => setTimeout(ok, 50))) if (await js(test)) return;
    throw new Error(`Timed out: ${what}`);
  };
  const size = (width, height) => send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 3, mobile: true });
  const theme = (value) => send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value }] });
  const open = async (scene) => {
    await send("Page.navigate", { url: `${origin}/hub-phone.html?scene=${scene}` });
    await until(`document.readyState === "complete" && !!document.querySelector(".hp h1") && new URLSearchParams(location.search).get("scene") === ${JSON.stringify(scene)}`, scene);
    await js("document.fonts.ready.then(() => true)");
  };
  const press = (selector, words = "") => js(`(() => { const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find((e) => e.textContent.includes(${JSON.stringify(words)})); el.click(); })()`);
  const text = () => js(`document.querySelector(".hp").innerText`);
  const focusBox = () => js(`document.querySelector(".hp-foot textarea").focus()`);
  const shot = async (name) => {
    if (!shots) return;
    fs.mkdirSync(shots, { recursive: true });
    fs.writeFileSync(path.join(shots, `${name}.png`), Buffer.from((await send("Page.captureScreenshot", { format: "png" })).data, "base64"));
  };
  for (const domain of ["Page", "Runtime", "Network"]) await send(`${domain}.enable`);

  // Every state fits, can be pressed with a thumb, and does not make an iPhone zoom in.
  for (const [width, height] of [[320, 568], [375, 553], [390, 664], [390, 844], [430, 932], [844, 390]]) {
    await size(width, height);
    for (const scene of SCENES) {
      await open(scene);
      for (const tab of ["History", "Notes", "Conversation"]) {
        await press("[role=tab]", tab);
        await js(`document.querySelectorAll(".hp details").forEach((d) => { d.open = true; })`);
        const bad = await js(`(() => {
          const out = [], name = (e) => e.tagName + " " + e.textContent.slice(0, 30);
          if (document.documentElement.scrollWidth > innerWidth) out.push("page is too wide");
          for (const e of document.querySelectorAll(".hp-scroll, .hp-head, .hp-foot")) if (e.scrollWidth > e.clientWidth) out.push(e.className + " is too wide");
          for (const e of document.querySelectorAll(".hp :is(button, summary, select, textarea)")) {
            const r = e.getBoundingClientRect();
            if (r.height < 43.5) out.push(name(e) + " is " + r.height + "px high");
            if (r.right > innerWidth + 0.5 || r.left < -0.5) out.push(name(e) + " is cut off");
          }
          for (const e of document.querySelectorAll(".hp :is(select, textarea)")) if (parseFloat(getComputedStyle(e).fontSize) < 16) out.push("small field");
          const scroll = document.querySelector(".hp-scroll");
          if (scroll && scroll.scrollHeight > scroll.clientHeight && scroll.clientHeight < 100) out.push("only " + scroll.clientHeight + "px to read in");
          return out;
        })()`);
        assert.deepEqual(bad, [], `${scene}, ${tab}, ${width}x${height}`);
      }
    }
  }
  console.log("PASS every state fits from 320 to 430 px wide, with the bars of Safari, and on its side, with targets of 44 px");

  // Looking around and writing a draft sends nothing.
  await size(390, 844);
  await open("first");
  const before = [requests.length, asked.length];
  for (const tab of ["History", "Notes", "Conversation"]) await press("[role=tab]", tab);
  await js(`document.querySelector("[role=tab][aria-selected=true]").focus()`);
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 });
  await until(`document.activeElement.textContent === "History" && document.activeElement.ariaSelected === "true"`, "arrow keys go through the tabs");
  await press(".hp-record summary", "air pressure");
  await press("[role=tab]", "Conversation");
  await focusBox();
  await send("Input.insertText", { text: "Is the drift gone?" });
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" });
  assert((await text()).includes("Nothing is running"), "Enter sent the first message");
  assert.deepEqual([requests.length, asked.length], before, "Browsing made a request");
  console.log("PASS reading, switching and writing a draft make no request and start nothing");

  // The first message goes out once, from a button that says what it does.
  await press(".hp-foot button", "Send and start assistant");
  await until(`document.querySelector(".hp-foot button").disabled && document.querySelector(".hp-foot textarea").readOnly`, "on its way");
  await until(`document.querySelectorAll(".hp-talk li").length === 1 && document.querySelector(".hp-foot textarea").value === ""`, "first message arrived");
  assert((await text()).includes("The Hub assistant is working"));

  // Its answer is lost. The words survive another tab and project, and a second try is the same message.
  await open("unclear");
  await focusBox();
  await send("Input.insertText", { text: "Is the drift gone?" });
  await press(".hp-foot button", "Send and start assistant");
  await press("[role=tab]", "Notes");
  await js(`(() => { const s = document.querySelector(".hp-project select"); s.value = "ovens"; s.dispatchEvent(new Event("change", { bubbles: true })); })()`);
  await until(`document.querySelector(".hp h1").textContent === "Bread oven timer"`, "other project");
  await press("[role=tab]", "Conversation");
  assert.equal(await js(`document.querySelector(".hp-foot textarea").value`), "", "A draft went to another project");
  await js(`(() => { const s = document.querySelector(".hp-project select"); s.value = "gauges"; s.dispatchEvent(new Event("change", { bubbles: true })); })()`);
  await until(`document.querySelector(".hp-bad")?.textContent.includes("It is not known whether this arrived")`, "lost answer");
  assert.equal(await js(`document.querySelector(".hp-foot textarea").value`), "Is the drift gone?");
  assert(!(await text()).includes("Nothing is running"), "It says that nothing runs, although nobody knows");
  await shot("unclear-light");
  await press(".hp-foot button", "Send and start assistant");
  await until(`document.querySelectorAll(".hp-talk li").length === 1`, "second try");
  assert.deepEqual([requests.length - before[0], asked.length - before[1]].map((n) => n > 0), [true, true]);
  console.log("PASS the first message starts once, and a lost answer loses and repeats nothing");

  // The end of a conversation shows first.
  await open("returning");
  const end = await js(`(() => { const e = document.querySelector(".hp-scroll"); return e.scrollHeight - e.clientHeight - e.scrollTop; })()`);
  assert(end < 2, `The conversation opened ${end}px above its end`);

  for (const color of ["light", "dark"]) {
    await theme(color);
    for (const scene of SCENES.filter((s) => s !== "unclear")) {
      await open(scene);
      await shot(`${scene}-${color}`);
    }
    await open("partial");
    await press("[role=tab]", "Notes");
    await shot(`notes-${color}`);
  }
  const wrong = [...requests.filter((r) => !r.startsWith(`GET ${origin}/`) && !r.startsWith("GET data:")), ...asked.filter((r) => !/^GET \/(hub-phone\.html|assets\/|fonts\/|favicon\.ico)/.test(r))];
  assert.deepEqual(wrong, [], "Requests that the page must not make");
  assert.deepEqual(problems, [], "Errors on the page");
  console.log("PASS only the page's own files were loaded, and no error was reported");
} finally {
  proc.kill("SIGTERM");
  await new Promise((ok) => { proc.exitCode !== null || proc.signalCode ? ok() : proc.once("exit", ok); setTimeout(ok, 2000).unref(); });
  server.close();
  fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
}
