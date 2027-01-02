// Entry for the dedicated Node build. Run dist/laptop-launcher.mjs only after cutover.
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync, writeSync } from "node:fs";
import http from "node:http";
import { homedir } from "node:os";
import path from "node:path";
import { isatty } from "node:tty";
import { isDeepStrictEqual } from "node:util";
import { createLaptopFallbackHandler, generateFallbackToken, inspectSealedLegacyProfile } from "../server/laptopFallback.ts";
import { tokenMatches } from "../server/auth.ts";
import { openInApp, type OpenFileDeps } from "../server/openFile.ts";
import { loadLaptopProjectIndex } from "../server/laptopProjectIndex.ts";

const policy = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const headers = {
  "cache-control": "no-store", "content-security-policy": policy, "x-content-type-options": "nosniff",
  "x-frame-options": "DENY", "referrer-policy": "no-referrer", "cross-origin-resource-policy": "same-origin",
};
const mime: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css",
  ".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf",
};

// Freeze the trusted build before listening. A request can only select an exact map key.
// No decoding, path normalization, directory fallback or disk access from request paths.
function browser() {
  const dir = path.join(import.meta.dirname, "laptop-fallback");
  const files = new Map<string, { data: Buffer; type: string }>();
  function add(relative: string) {
    const file = path.join(dir, relative);
    const stat = lstatSync(file);
    if (realpathSync.native(file) !== file || !stat.isFile() || stat.nlink !== 1) throw new Error("Unsafe fallback asset");
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const now = fstatSync(fd);
      if (stat.dev !== now.dev || stat.ino !== now.ino || now.nlink !== 1) throw new Error("Changed fallback asset");
      files.set("/" + relative, { data: readFileSync(fd), type: mime[path.extname(file)]! });
    } finally { closeSync(fd); }
  }
  add("laptop-fallback.html");
  for (const folder of ["assets", "fonts"]) {
    const base = path.join(dir, folder);
    if (realpathSync.native(base) !== base) throw new Error("Unsafe fallback folder");
    for (const name of readdirSync(base)) {
      const include = folder === "assets"
        ? /^(?:laptop-fallback-[\w-]+\.(?:js|css)|copy-tex-[\w-]+\.js|KaTeX_[\w-]+\.(?:woff2?|ttf))$/.test(name)
        : /^atkinson-hyperlegible-[\w-]+\.woff2$/.test(name);
      if (include) add(folder + "/" + name);
    }
  }
  const page = files.get("/laptop-fallback.html")!;
  const html = page.data.toString("utf8");
  const scripts = [...html.matchAll(/<script\b[^>]* src="([^"]+)"/g)];
  if (scripts.length !== 1 || !scripts[0]![1]!.startsWith("/assets/laptop-fallback-") ||
      [...html.matchAll(/(?:src|href)="([^"]+)"/g)].some(match => !files.has(match[1]!))) {
    throw new Error("Build the dedicated laptop page first");
  }
  files.set("/", page);
  return files;
}

function permitted(req: http.IncomingMessage, hosts: Set<string>) {
  const h = req.headersDistinct;
  const host = req.headers.host;
  if (req.socket.remoteAddress !== "127.0.0.1" || !host || h.host?.length !== 1 || !hosts.has(host)) return 421;
  if (req.method !== "GET" && !h.origin) return 403;
  if (h.origin && (h.origin.length !== 1 || req.headers.origin !== "http://" + host)) return 403;
  if (h["sec-fetch-site"] && !["same-origin", "none"].includes(req.headers["sec-fetch-site"] ?? "")) return 403;
  if (h.authorization && h.authorization.length !== 1) return 400;
  return 0;
}

function apiPath(url: string) {
  const [route, query, extra] = url.split("?");
  if (extra !== undefined || url.includes("#")) return false;
  if (query === undefined && (route === "/api/fallback/health" || route === "/api/fallback/projects")) return true;
  if (!route || route.includes("..") ||
      !/^\/api\/fallback\/atlas\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}(?:\/map|\/source(?:\/open)?)?$/.test(route)) return false;
  if (query === undefined) return true;
  if (!route.endsWith("/source")) return false;
  const params = new URLSearchParams(query);
  return [...params.keys()].every(k => ["root", "path", "from"].includes(k) && params.getAll(k).length === 1);
}

const bundles = {
  codex: "com.openai.codex",
  claude: "com.anthropic.claudefordesktop",
  agy: "com.google.antigravity",
} as const;

const clickId = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

async function openApplication(req: http.IncomingMessage, res: http.ServerResponse, token: string,
  inspect: () => void, open: OpenFileDeps["open"], reserved: Set<string>) {
  function reply(status: number, body: object) {
    res.writeHead(status, { ...headers, "content-type": "application/json", connection: "close" })
      .end(JSON.stringify(body));
  }
  if (req.method !== "POST") return reply(405, { error: "POST required" });
  if (!tokenMatches("Bearer " + token, req.headers.authorization)) return reply(401, { error: "Unauthorized" });
  const ids = req.headersDistinct["x-atlas-open-id"];
  const id = ids?.[0]?.toLowerCase();
  if (ids?.length !== 1 || !id || !clickId.test(id)) {
    return reply(400, { error: "Expected one X-Atlas-Open-Id UUID", code: "invalid_open_id" });
  }
  if (req.headersDistinct["content-type"]?.length !== 1 || req.headers["content-encoding"] !== undefined ||
      !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers["content-type"] ?? "")) {
    return reply(415, { error: "JSON required" });
  }
  const unavailable = () => reply(503, { error: "Laptop fallback stopped", code: "legacy_registry_unsealed" });
  try { inspect(); } catch { return unavailable(); }
  const limit = 128;
  const tooBig = () => reply(413, { error: "Request too large" });
  if (Number(req.headers["content-length"]) > limit) return tooBig();
  let size = 0;
  const parts: Buffer[] = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) return tooBig();
    parts.push(chunk);
  }
  // A single literal field also rules out duplicate keys, which JSON.parse would merge.
  const body = Buffer.concat(parts).toString("utf8");
  const name = /^[ \t\r\n]*\{[ \t\r\n]*"app"[ \t\r\n]*:[ \t\r\n]*"(codex|claude|agy)"[ \t\r\n]*\}[ \t\r\n]*$/.exec(body)?.[1];
  if (name !== "codex" && name !== "claude" && name !== "agy") return reply(400, { error: "Expected one supported app" });
  if (res.destroyed || !req.complete) return;
  try { inspect(); } catch { return unavailable(); }
  // A browser can retry a POST after losing a response. Reserve synchronously before
  // the effect, including while it is pending. Even an error cannot prove no app opened.
  if (reserved.has(id)) {
    return reply(409, { error: "Click already received. Check the app before trying again.", code: "open_already_requested" });
  }
  if (open === openInApp && process.platform !== "darwin") {
    return reply(503, { error: "Application unavailable on this laptop", code: "app_unavailable" });
  }
  reserved.add(id);
  try {
    // openInApp uses execFile("/usr/bin/open", args). No caller-provided arguments.
    await open(["-b", bundles[name]]);
  } catch {
    // A timeout can arrive after macOS received the request. Never retry this click.
    return reply(503, { error: "Check whether the application opened before trying again", code: "app_open_uncertain" });
  }
  reply(200, { ok: true });
}

export interface LaptopLaunch {
  enabled: true;
  home: string;
  machineId: string;
  profileGeneration: string;
  minGeneration: number;
  holdId: string;
  /** Only tests request an ephemeral loopback port. */
  port?: 0;
  open?: OpenFileDeps["open"];
  giveKey(key: string): void;
}

export async function launchLaptop(options: LaptopLaunch) {
  const { enabled, home, machineId, profileGeneration, minGeneration, holdId, port = 7777 } = options;
  if (enabled !== true || (port !== 0 && port !== 7777) || !Number.isSafeInteger(minGeneration) || minGeneration < 1 ||
      !machineId || !profileGeneration || !holdId || realpathSync.native(home) !== home) throw new Error("Missing laptop pins");
  if (port === 0 && !options.open) throw new Error("An ephemeral launch needs an isolated opener");
  const open = options.open ?? openInApp;
  const expectedScope = { machineId, profileGeneration, profileDir: path.join(home, ".config", "agent-manager") };
  const load = () => loadLaptopProjectIndex({ home, expectedScope, minGeneration });
  const pinnedSeal = inspectSealedLegacyProfile(home);
  if (pinnedSeal.holdId !== holdId) throw new Error("Unexpected cutover hold");
  const projectIndex = load();
  const files = browser();
  const token = generateFallbackToken();
  const reserved = new Set<string>(); // Same lifetime as this launcher's bearer key.
  const allowedHosts = new Set<string>();
  let stopped = false;

  // The backend holds both SQLite read locks through rename. Compare the supplied
  // seal and index here. Reopening a SQLite file could release the process locks.
  function verifyPinned(current: typeof pinnedSeal) {
    try {
      if (stopped || !isDeepStrictEqual(pinnedSeal, current) ||
          load().revision !== projectIndex.revision) throw new Error();
    } catch {
      stopped = true;
      throw new Error("Laptop fallback no longer available");
    }
  }
  function inspectSeal() {
    try { verifyPinned(inspectSealedLegacyProfile(home)); }
    catch { stopped = true; throw new Error("Laptop fallback no longer available"); }
  }

  const api = createLaptopFallbackHandler({
    home, token, allowedHosts, projectIndex, verifySeal: verifyPinned, pinnedSeal, open,
    onSealFailure() { stopped = true; },
  });
  async function handleApi(url: string, req: http.IncomingMessage, res: http.ServerResponse) {
    if (url === "/api/fallback/open-app") return openApplication(req, res, token, inspectSeal, open, reserved);
    if (!tokenMatches("Bearer " + token, req.headers.authorization)) {
      res.writeHead(401, headers).end();
      return;
    }
    try { inspectSeal(); } catch {
      res.writeHead(503, { ...headers, "content-type": "application/json" })
        .end(JSON.stringify({ code: "legacy_registry_unsealed" }));
      return;
    }
    await api(req, res);
  }

  const server = http.createServer((req, res) => {
    const reject = (status: number) => res.writeHead(status, headers).end();
    const denied = permitted(req, allowedHosts);
    if (denied) return reject(denied);
    const url = req.url ?? "";
    if (url.startsWith("/api/")) {
      if (url !== "/api/fallback/open-app" && !apiPath(url)) return reject(403);
      void handleApi(url, req, res).catch(() => {
        if (res.headersSent) res.destroy();
        else reject(500);
      });
      return;
    }
    if (req.method !== "GET") return reject(405);
    const file = files.get(url);
    if (!file) return reject(404);
    try { inspectSeal(); } catch { return reject(503); }
    res.writeHead(200, { ...headers, "content-type": file.type }).end(file.data);
  });

  function close() {
    stopped = true;
    return new Promise<void>(resolve => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }

  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen({ host: "127.0.0.1", port, exclusive: true }, () => {
        server.off("error", reject);
        resolve();
      });
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No local address");
    allowedHosts.add("localhost:" + address.port);
    allowedHosts.add("127.0.0.1:" + address.port);
    inspectSeal();
    options.giveKey(token);
    return { port: address.port, close };
  } catch (error) {
    await close();
    throw error;
  }
}

// Never send the key to stdout/stderr, a URL, a file or the clipboard. Require an
// interactive private terminal and clear its alternate screen on Enter or exit.
function showKey(key: string) {
  if (!process.stdin.isTTY || process.env.TERM === "dumb") throw new Error("Use a private terminal");
  const fd = openSync("/dev/tty", constants.O_WRONLY);
  if (!isatty(fd)) { closeSync(fd); throw new Error("No controlling terminal"); }
  const timeout = setTimeout(hide, 60_000);
  function hide() {
    clearTimeout(timeout);
    process.removeListener("exit", hide);
    process.stdin.removeListener("data", hide);
    process.stdin.pause();
    writeSync(fd, "\x1b[2J\x1b[H\x1b[?1049l");
    closeSync(fd);
  }
  process.once("exit", hide);
  process.stdin.once("data", hide);
  writeSync(fd, "\x1b[?1049h\x1b[2J\x1b[HOpen http://127.0.0.1:7777/ in a private window.\nEnter the key below. Press Enter here to hide it, or wait 60 seconds.\n\n" + key + "\n");
}

if (import.meta.main) {
  const [action, machineId, profileGeneration, floor, holdId, ...extra] = process.argv.slice(2);
  if (path.basename(import.meta.filename) !== "laptop-launcher.mjs" || action !== "--start" || !machineId || !profileGeneration || !floor || !/^[1-9]\d*$/.test(floor) ||
      !holdId || extra.length || !process.stdin.isTTY) {
    console.error("Run in a private terminal with --start MACHINE PROFILE_GENERATION MIN_INDEX_GENERATION HOLD_ID");
    process.exitCode = 1;
  } else {
    try {
      const app = await launchLaptop({ enabled: true, home: realpathSync.native(homedir()), machineId,
        profileGeneration, minGeneration: Number(floor), holdId, giveKey: showKey });
      const stop = () => { void app.close().then(() => process.exit(0)); };
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
      console.log("Laptop fallback is listening on http://127.0.0.1:7777/ until Ctrl-C.");
    } catch (err) {
      console.error((err as NodeJS.ErrnoException).code === "EADDRINUSE"
        ? "Port 7777 is occupied. No other port was tried."
        : "Cannot start laptop fallback. Check the dedicated build, private terminal, cutover and laptop pins.");
      process.exitCode = 1;
    }
  }
}
